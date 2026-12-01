"""Check that a Gen4 login really comes from the robot it names.

The robot (tron OrbitalClient.login) sends
    {"vendor", "serial", "datetime", "firmware", "signature"}
where signature = base64(RSA PKCS#1 v1.5 SHA-256 over
    vendor.lower() + "\\n" + serial.lower() + "\\n" + datetime)
made with /user/trustzone/.rsa/robot-private.pem.

The robot never sends its public key to the server: Neato's cloud had it from the
factory, and the Neato app only ever read it over BLE. So the server works it out from
the logins themselves. For a signature s over a message whose PKCS#1 encoding is m,
s^e - m is a multiple of the modulus n. Two logins give two such multiples, and their
gcd is n (times, at most, a few small factors that are divided out). The key found
this way is only pinned if every login it came from verifies against it, which proves
whoever sent them holds the robot's private key.

Every login is refused until the robot's key is known:
  1. A robot with no key on file is refused, but its signed login is kept.
  2. It reconnects and logs in again, refused again, giving a second signed login.
  3. A background worker derives the key from the two, verifies both, and pins it.
  4. From then on a login is accepted only if it verifies against the pinned key, its
     datetime is within GEN4_LOGIN_MAX_SKEW_S of server time and is later than the last
     accepted (or enrolled) login, so recorded logins can't be replayed.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import logging
import math
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from itertools import combinations

from vacuula_server.db import get_session
from vacuula_server.env import GEN4_LOGIN_MAX_SKEW_S
from vacuula_server.gen4.data import Gen4LoginKey

try:  # big-number gcd: ~1 minute with gmpy2, far too slow with plain Python ints
    import gmpy2  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover
    gmpy2 = None

logger = logging.getLogger(__name__)

MIN_KEY_BITS = 1024
MAX_KEY_BITS = 4096
MAX_FIELD_LEN = 256
# Public exponents to try when deriving a key; Neato's robot keys use 65537
DERIVE_EXPONENTS = (65537, 3)
# Signed logins kept per robot that has no key yet
SAMPLES_PER_ROBOT = 4
# Robots without a key that are tracked at once; the oldest is dropped beyond this
MAX_ENROLLING_ROBOTS = 16

# DER encoding of OID 1.2.840.113549.1.1.1 (rsaEncryption)
_RSA_ENCRYPTION_OID = bytes.fromhex("2a864886f70d010101")
# DER DigestInfo prefix for SHA-256, RFC 8017 section 9.2 note 1
_SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")


@dataclass(frozen=True)
class RsaPublicKey:
    n: int
    e: int

    @property
    def bits(self) -> int:
        return self.n.bit_length()

    def fingerprint(self) -> str:
        der = _spki_der(self)
        digest = hashlib.sha256(der).hexdigest()
        return "SHA256:" + ":".join(digest[i:i + 2] for i in range(0, 32, 2))

    def to_pem(self) -> str:
        body = base64.b64encode(_spki_der(self)).decode()
        lines = "\n".join(body[i:i + 64] for i in range(0, len(body), 64))
        return f"-----BEGIN PUBLIC KEY-----\n{lines}\n-----END PUBLIC KEY-----\n"


class InvalidPublicKey(ValueError):
    pass


# --- DER encoding / decoding ----------------------------------------------

def _der(tag: int, value: bytes) -> bytes:
    n = len(value)
    if n < 0x80:
        length = bytes([n])
    else:
        raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
        length = bytes([0x80 | len(raw)]) + raw
    return bytes([tag]) + length + value


def _der_int(x: int) -> bytes:
    raw = x.to_bytes(x.bit_length() // 8 + 1, "big")  # leading 0 keeps it positive
    return _der(0x02, raw)


def _spki_der(key: RsaPublicKey) -> bytes:
    rsa_key = _der(0x30, _der_int(key.n) + _der_int(key.e))
    algorithm = _der(0x30, _der(0x06, _RSA_ENCRYPTION_OID) + b"\x05\x00")
    return _der(0x30, algorithm + _der(0x03, b"\x00" + rsa_key))


def _read_tlv(data: bytes, pos: int) -> tuple[int, bytes, int]:
    if pos + 2 > len(data):
        raise InvalidPublicKey("truncated DER")
    tag, length = data[pos], data[pos + 1]
    pos += 2
    if length & 0x80:
        n_len = length & 0x7F
        if n_len == 0 or n_len > 4 or pos + n_len > len(data):
            raise InvalidPublicKey("bad DER length")
        length = int.from_bytes(data[pos:pos + n_len], "big")
        pos += n_len
    if pos + length > len(data):
        raise InvalidPublicKey("truncated DER")
    return tag, data[pos:pos + length], pos + length


def _expect(data: bytes, pos: int, tag: int) -> tuple[bytes, int]:
    got, value, pos = _read_tlv(data, pos)
    if got != tag:
        raise InvalidPublicKey(f"expected DER tag 0x{tag:02x}, got 0x{got:02x}")
    return value, pos


def load_public_key_pem(pem: str) -> RsaPublicKey:
    """Parse the SPKI PEM this module stores."""
    try:
        body = pem.split("-----BEGIN PUBLIC KEY-----", 1)[1].split("-----END PUBLIC KEY-----", 1)[0]
        der = base64.b64decode("".join(body.split()), validate=True)
    except (IndexError, binascii.Error, ValueError):
        raise InvalidPublicKey("not a PEM PUBLIC KEY")
    seq, _ = _expect(der, 0, 0x30)
    alg, pos = _expect(seq, 0, 0x30)
    oid, _ = _expect(alg, 0, 0x06)
    if oid != _RSA_ENCRYPTION_OID:
        raise InvalidPublicKey("not an RSA public key")
    bits, _ = _expect(seq, pos, 0x03)
    rsa_seq, _ = _expect(bits[1:], 0, 0x30)
    n_raw, pos = _expect(rsa_seq, 0, 0x02)
    e_raw, _ = _expect(rsa_seq, pos, 0x02)
    return RsaPublicKey(int.from_bytes(n_raw, "big"), int.from_bytes(e_raw, "big"))


# --- signatures -------------------------------------------------------------

def _encoded_message(message: bytes, k: int) -> bytes:
    """EMSA-PKCS1-v1_5 encoding with SHA-256 (RFC 8017 section 9.2)."""
    t = _SHA256_DIGEST_INFO + hashlib.sha256(message).digest()
    return b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t


def verify_pkcs1v15_sha256(key: RsaPublicKey, message: bytes, signature: bytes) -> bool:
    """RSASSA-PKCS1-v1_5 verification with SHA-256 (RFC 8017 section 8.2.2)."""
    k = (key.n.bit_length() + 7) // 8
    if len(signature) != k or k < len(_SHA256_DIGEST_INFO) + 32 + 11:
        return False
    s = int.from_bytes(signature, "big")
    if s >= key.n:
        return False
    em = pow(s, key.e, key.n).to_bytes(k, "big")
    return hmac.compare_digest(em, _encoded_message(message, k))


def login_string(vendor: str, serial: str, dt: str) -> bytes:
    """What the robot signs, see tron OrbitalClient._compute_login_signature."""
    return f"{vendor.lower()}\n{serial.lower()}\n{dt}".encode()


def parse_login_datetime(value: str) -> datetime:
    """The robot sends datetime.utcnow().isoformat() + "Z"."""
    dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


# --- deriving a robot's key from its logins ------------------------------------

@dataclass(frozen=True)
class LoginSample:
    message: bytes      # the signed login string
    signature: bytes
    login_dt: datetime


def _strip_small_factors(g, n_bits_max: int):
    """Divide out the small factors the gcd may carry on top of the modulus."""
    for p in range(2, 1 << 16):
        if g.bit_length() <= n_bits_max:
            break
        while g % p == 0:
            g //= p
    return g


def derive_public_key(a: LoginSample, b: LoginSample) -> RsaPublicKey | None:
    """The public key both logins were signed with, or None if they don't share one."""
    k = len(a.signature)
    if k != len(b.signature) or not (MIN_KEY_BITS // 8 <= k <= MAX_KEY_BITS // 8):
        return None
    big = gmpy2.mpz if gmpy2 is not None else int
    gcd = gmpy2.gcd if gmpy2 is not None else math.gcd
    for e in DERIVE_EXPONENTS:
        values = [
            big(int.from_bytes(x.signature, "big")) ** e - int.from_bytes(_encoded_message(x.message, k), "big")
            for x in (a, b)
        ]
        g = _strip_small_factors(gcd(*values), 8 * k)
        n = int(g)
        if n.bit_length() < 8 * k - 7 or n.bit_length() > 8 * k:
            continue
        key = RsaPublicKey(n, e)
        if all(verify_pkcs1v15_sha256(key, x.message, x.signature) for x in (a, b)):
            return key
    return None


@dataclass
class _Enrollment:
    samples: deque[LoginSample] = field(default_factory=lambda: deque(maxlen=SAMPLES_PER_ROBOT))
    tried: set[tuple[bytes, bytes]] = field(default_factory=set)


_enrollments: dict[str, _Enrollment] = {}
_enroll_lock = threading.Lock()
_derive_queue: deque[str] = deque()
_derive_wakeup = threading.Event()
_derive_worker: threading.Thread | None = None


def _record_sample(serial: str, sample: LoginSample) -> None:
    global _derive_worker
    with _enroll_lock:
        enrollment = _enrollments.get(serial)
        if enrollment is None:
            if len(_enrollments) >= MAX_ENROLLING_ROBOTS:
                oldest = next(iter(_enrollments))
                logger.warning("Too many Gen4 robots waiting for key enrollment, forgetting %s", oldest)
                del _enrollments[oldest]
            enrollment = _enrollments[serial] = _Enrollment()
        if any(s.message == sample.message for s in enrollment.samples):
            return
        enrollment.samples.append(sample)
        if len(enrollment.samples) >= 2 and serial not in _derive_queue:
            _derive_queue.append(serial)
            _derive_wakeup.set()
        if _derive_worker is None or not _derive_worker.is_alive():
            _derive_worker = threading.Thread(target=_derive_loop, name="gen4-key-derive", daemon=True)
            _derive_worker.start()


def _next_pair(serial: str) -> tuple[LoginSample, LoginSample] | None:
    with _enroll_lock:
        enrollment = _enrollments.get(serial)
        if enrollment is None:
            return None
        # Each pair is tried once; a new login brings new pairs. So the work per robot is
        # bounded by how many logins it sends, which the robot's reconnect backoff limits.
        for a, b in combinations(reversed(enrollment.samples), 2):
            pair_id = (a.signature, b.signature)
            if pair_id not in enrollment.tried:
                enrollment.tried.add(pair_id)
                return a, b
        live = {x.signature for x in enrollment.samples}
        enrollment.tried = {t for t in enrollment.tried if t[0] in live and t[1] in live}
        return None


def _derive_loop() -> None:
    """One derivation at a time, so a flood of fake logins can only cost one CPU core."""
    while True:
        with _enroll_lock:
            serial = _derive_queue.popleft() if _derive_queue else None
            if serial is None:
                _derive_wakeup.clear()
            else:
                _deriving.add(serial)
        if serial is None:
            _derive_wakeup.wait()
            continue
        try:
            _derive_for(serial)
        except Exception:
            logger.exception("Gen4 key derivation for %s failed", serial)
        finally:
            with _enroll_lock:
                _deriving.discard(serial)


def _derive_for(serial: str) -> None:
    if gmpy2 is None:
        logger.warning("gmpy2 is not installed; working out a Gen4 login key will take very long")
    while (pair := _next_pair(serial)) is not None:
        started = time.monotonic()
        logger.info("Working out the login key of Gen4 robot %s from two of its logins", serial)
        key = derive_public_key(*pair)
        took = time.monotonic() - started
        if key is None:
            logger.warning("Two logins for %s were not signed with the same key (%.0fs)", serial, took)
            continue
        last_dt = max(x.login_dt for x in pair)
        with _verify_lock, get_session() as session:
            if session.get(Gen4LoginKey, serial) is None:
                session.add(Gen4LoginKey(
                    serial=serial,
                    public_key=key.to_pem(),
                    registered_at=datetime.now(timezone.utc).isoformat(),
                    last_login_at=last_dt.isoformat(),
                ))
                session.commit()
                logger.info("Pinned the login key of Gen4 robot %s: %s (%d bits, %.0fs)",
                            serial, key.fingerprint(), key.bits, took)
        with _enroll_lock:
            _enrollments.pop(serial, None)
        return


_deriving: set[str] = set()


def wait_for_enrollments(timeout: float) -> bool:
    """For tests: wait until no derivation is queued or running."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with _enroll_lock:
            busy = bool(_derive_queue) or bool(_deriving)
        if not busy:
            return True
        time.sleep(0.2)
    return False


# --- login decision -----------------------------------------------------------

# Serialises "check the key row, then update last_login" so two logins with the
# same signed datetime can't both pass the replay check.
_verify_lock = threading.Lock()


@dataclass(frozen=True)
class LoginCheck:
    ok: bool
    serial: str | None
    reason: str


def check_login(msg: dict, now: datetime | None = None) -> LoginCheck:
    """Decide whether a Gen4 login may be accepted. Only logins that verify against the
    robot's pinned key are; a robot without one is refused while its key is worked out."""
    serial, vendor, dt_raw, signature_b64 = (msg.get(k) for k in ("serial", "vendor", "datetime", "signature"))

    if not isinstance(serial, str) or not serial or len(serial) > MAX_FIELD_LEN:
        return LoginCheck(False, None, "missing or invalid serial")
    for name, value in (("vendor", vendor), ("datetime", dt_raw), ("signature", signature_b64)):
        if not isinstance(value, str) or not value or (name != "signature" and len(value) > MAX_FIELD_LEN):
            return LoginCheck(False, serial, f"missing or invalid {name}")
    assert isinstance(vendor, str) and isinstance(dt_raw, str) and isinstance(signature_b64, str)

    try:
        signature = base64.b64decode(signature_b64, validate=True)
    except (binascii.Error, ValueError):
        return LoginCheck(False, serial, "signature is not valid base64")
    if len(signature) > MAX_KEY_BITS // 8:
        return LoginCheck(False, serial, "signature is too long")
    try:
        login_dt = parse_login_datetime(dt_raw)
    except ValueError:
        return LoginCheck(False, serial, f"unreadable datetime {dt_raw!r}")

    now = now or datetime.now(timezone.utc)
    if GEN4_LOGIN_MAX_SKEW_S > 0:
        skew = login_dt - now
        if abs(skew) > timedelta(seconds=GEN4_LOGIN_MAX_SKEW_S):
            return LoginCheck(
                False, serial,
                f"login datetime {dt_raw} is {skew.total_seconds():+.0f}s from server time "
                f"(allowed +/-{GEN4_LOGIN_MAX_SKEW_S}s); check the robot's clock/NTP",
            )

    message = login_string(vendor, serial, dt_raw)

    with _verify_lock, get_session() as session:
        row = session.get(Gen4LoginKey, serial)
        if row is None:
            _record_sample(serial, LoginSample(message, signature, login_dt))
            return LoginCheck(False, serial, "login key not known yet; keeping this signed login to work it out")

        try:
            key = load_public_key_pem(row.public_key)
        except InvalidPublicKey as e:
            return LoginCheck(False, serial, f"stored login key is unusable: {e}")

        if not verify_pkcs1v15_sha256(key, message, signature):
            return LoginCheck(False, serial, f"signature does not match the robot's key {key.fingerprint()}")

        if row.last_login_at is not None and login_dt <= parse_login_datetime(row.last_login_at):
            return LoginCheck(False, serial, f"login datetime {dt_raw} is not after the last accepted login {row.last_login_at} (replay?)")

        row.last_login_at = login_dt.isoformat()
        session.commit()

    return LoginCheck(True, serial, f"signature verified with {key.fingerprint()}")
