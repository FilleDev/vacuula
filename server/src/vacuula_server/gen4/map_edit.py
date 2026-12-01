"""Map editor endpoints (gen4).

GET  /api/robot/<serial>/maps/<map_id>/raw/<rank|real>
    The floor plan's map file as the robot sent it (zlib-compressed PGM).
POST /api/robot/<serial>/maps/<map_id>/edit
    Saves an edited copy of a floor plan as a NEW floor plan (new id), with
    the original's No-Go lines and zones copied over. The original stays as
    it is, so going back is promoting the original again. Sending the new
    version to the robot is the existing promote (POST .../<new id>/promote).

Body of the edit (JSON, every field optional):
    rank_binary  base64 of the edited rank map (.pgm.nz)
    real_binary  base64 of the edited real map (.pgm.nz)
    base         [x_mm, y_mm, dir_deg] of the charging base
    name         name of the new floor plan
A map that is not sent is copied unchanged. An edited map must keep the
original's header (size, origin, resolution, alignment) byte for byte.

How the robot reads these files (from its reverse-engineered firmware, see
the "reconstructed" project): a binary PGM after zlib, the cells starting
right after the single CR/blank behind the maximum value, rows from the
highest y down. The robot is given the compressed size by its own service
when the plan is promoted, so a file of another size than the original is
expected and fine.
"""
from __future__ import annotations

import base64
import binascii
import logging
import math
import re
import shutil
import uuid
import zlib
from typing import TYPE_CHECKING

from sqlalchemy import select

from vacuula_server.constants import MAPS_DIR
from vacuula_server.db import get_session
from vacuula_server.gen4.map_utils import parse_session
from vacuula_server.models.persistent_map import Boundary, FloorPlan

if TYPE_CHECKING:
    from vacuula_server.handlers.router import RouterHandler

logger = logging.getLogger(__name__)

RAW_FILES = {"rank": "rank_binary.pgm.nz", "real": "real_binary.pgm.nz"}
MAX_PACKED_BYTES = 8 * 1024 * 1024      # one compressed map
MAX_RAW_BYTES = 32 * 1024 * 1024        # one map after zlib (2000 x 2000 x 2 is 8 MB)
_HEADER = re.compile(
    rb"P5[^\n]*\n"                      # magic line
    rb"(?:#[^\n]*\n|\n)*"               # comments
    rb"\s*(\d+)\s+(\d+)[^\n]*\n"        # width height
    rb"(?:#[^\n]*\n|\n)*"               # comments
    rb"\s*(\d+)[ \r\n\t]"               # maximum value and ONE whitespace byte
)


class MapEditError(ValueError):
    pass


def split_pgm(raw: bytes) -> tuple[bytes, bytes, int, int, int]:
    """(header, cells, width, height, bytes per cell) of a decompressed PGM."""
    m = _HEADER.match(raw)
    if not m:
        raise MapEditError("not a binary PGM with a readable header")
    w, h, maxval = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if maxval not in (255, 65535):
        raise MapEditError(f"unsupported maximum value {maxval}")
    bpc = 1 if maxval == 255 else 2
    start = m.end()
    need = w * h * bpc
    if len(raw) - start != need:
        raise MapEditError(f"{len(raw) - start} bytes of cells, {need} expected for {w} x {h}")
    return raw[:start], raw[start:], w, h, bpc


def _inflate(packed: bytes) -> bytes:
    d = zlib.decompressobj()
    try:
        raw = d.decompress(packed, MAX_RAW_BYTES + 1)
    except zlib.error:
        raise MapEditError("not a zlib-compressed map")
    if len(raw) > MAX_RAW_BYTES or d.unconsumed_tail:
        raise MapEditError("map too large")
    if not d.eof:
        raise MapEditError("incomplete zlib stream")
    return raw


def check_edited(original_packed: bytes, edited_packed: bytes) -> None:
    """Raises MapEditError unless the edited map has the original's header and size."""
    orig_header, _, _, _, _ = split_pgm(_inflate(original_packed))
    new_header, _, _, _, _ = split_pgm(_inflate(edited_packed))
    if new_header != orig_header:
        raise MapEditError("the edited map's header differs from the original's")


def _b64(field: str, value) -> bytes:
    if not isinstance(value, str):
        raise MapEditError(f"{field} must be a base64 string")
    if len(value) > MAX_PACKED_BYTES * 4 // 3 + 4:
        raise MapEditError(f"{field} too large")
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise MapEditError(f"{field} is not valid base64")


def _base(value, fp: FloorPlan) -> tuple[float, float, float]:
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        raise MapEditError("base must be [x_mm, y_mm, dir_deg]")
    try:
        x, y, d = (float(v) for v in value)
    except (TypeError, ValueError):
        raise MapEditError("base must be numbers")
    if not all(math.isfinite(v) for v in (x, y, d)):
        raise MapEditError("base must be finite numbers")
    ox, oy = fp.origin
    w, h = fp.imgsize
    res = fp.resolution
    if not (ox <= x < ox + w * res and oy <= y < oy + h * res):
        raise MapEditError("base lies outside the map")
    return (round(x), round(y), round(d % 360.0, 3))


def _floorplan(serial: str, map_id: str) -> FloorPlan | None:
    with get_session() as session:
        fp = session.get(FloorPlan, map_id)
    if fp is None or fp.robot != serial:
        return None
    return fp


def get_raw_map(req: RouterHandler, serial: str, map_id: str, which: str) -> None:
    """GET /robot/<serial>/maps/<map_id>/raw/<rank|real>"""
    name = RAW_FILES.get(which)
    fp = _floorplan(serial, map_id) if name else None
    if fp is None:
        req.send_not_found("Map not found")
        return
    try:
        data = (MAPS_DIR / fp.robot / fp.id / name).read_bytes()
    except OSError:
        req.send_not_found("Map file not found")
        return
    req.send_response_data(data, close=True, status=200, content_type="application/octet-stream", cache_control="no-store")


def post_edit(req: RouterHandler, serial: str, map_id: str) -> None:
    """POST /robot/<serial>/maps/<map_id>/edit - save an edited copy as a new floor plan"""
    data = req.read_json()
    if data is None:
        return
    if not isinstance(data, dict):
        req.send_bad_request("JSON object expected")
        return

    fp = _floorplan(serial, map_id)
    if fp is None:
        req.send_not_found("Map not found")
        return

    src = MAPS_DIR / fp.robot / fp.id
    try:
        files = {k: (src / n).read_bytes() for k, n in RAW_FILES.items()}
    except OSError:
        req.send_not_found("Map files not found")
        return

    try:
        for which in ("rank", "real"):
            field = f"{which}_binary"
            if data.get(field) is not None:
                edited = _b64(field, data[field])
                check_edited(files[which], edited)
                files[which] = edited
        base = _base(data["base"], fp) if data.get("base") is not None else tuple(fp.base)
        name = data.get("name")
        if name is not None and (not isinstance(name, str) or not name.strip() or len(name) > 200):
            raise MapEditError("name must be a non-empty string")
    except MapEditError as e:
        req.send_bad_request(str(e))
        return

    new_id = str(uuid.uuid4())
    dst = MAPS_DIR / fp.robot / new_id
    try:
        dst.mkdir(parents=True, exist_ok=False)
        for which, n in RAW_FILES.items():
            (dst / n).write_bytes(files[which])
        # floormap.json / runmap.json for the map view
        parse_session(dst / RAW_FILES["rank"], dst / RAW_FILES["real"], dst)
    except Exception:
        logger.exception("map edit: could not write the new floor plan %s for %s", new_id, serial)
        shutil.rmtree(dst, ignore_errors=True)
        req.send_internal_error("Could not save the edited map")
        return

    try:
        with get_session() as session:
            session.add(FloorPlan(
                id=new_id,
                robot=fp.robot,
                name=name.strip() if name else f"{fp.name} (edited)",
                promoted=False,
                in_maps_list=True,
                base=list(base),
                origin=fp.origin,
                resolution=fp.resolution,
                alignment=fp.alignment,
                imgsize=fp.imgsize,
                # the robot's own date for the plan; the promote sends it back
                # as date_created, so keep the format it gave
                created_at=fp.created_at,
            ))
            # flush the floor plan first: SQLite enforces the boundaries' foreign key
            session.flush()
            boundaries = session.execute(select(Boundary).where(Boundary.floorplan == fp.id)).scalars().all()
            for b in boundaries:
                session.add(Boundary(
                    id=str(uuid.uuid4()),
                    floorplan=new_id,
                    name=b.name,
                    color=b.color,
                    type=b.type,
                    function=b.function,
                    vertices=b.vertices,
                    enabled=b.enabled,
                ))
            session.commit()
            copied = len(boundaries)
    except Exception:
        logger.exception("map edit: could not store the new floor plan %s for %s", new_id, serial)
        shutil.rmtree(dst, ignore_errors=True)
        req.send_internal_error("Could not save the edited map")
        return

    logger.info("map edit: floor plan %s of %s saved as %s (%d boundaries copied)", fp.id, serial, new_id, copied)
    req.send_created({"id": new_id, "from": fp.id, "boundaries_copied": copied, "base": list(base)})
