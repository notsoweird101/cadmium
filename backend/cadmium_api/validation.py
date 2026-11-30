"""Wire validation for browser geometry, upload manifests and viewer presets."""

import re
import struct
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints, field_validator

from .errors import ApiError

MIB = 1024**2
MAX_MODEL_BYTES = 100 * MIB
MAX_ASSEMBLY_FILES = 32
MAX_IMAGE_BYTES = 2 * MIB
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
FORMATS = {"STEP", "STP", "IGES", "IGS", "BREP", "STL", "OBJ", "PLY", "3MF", "FBX", "GLTF", "GLB"}
VISIBILITY = Literal["private", "unlisted", "public"]
Vec3 = Annotated[list[FiniteFloat], Field(min_length=3, max_length=3)]
PartName = Annotated[str, StringConstraints(max_length=512)]


class ViewState(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    v: Literal[1]
    camera: Vec3
    target: Vec3
    hidden: Annotated[list[PartName], Field(max_length=20_000)]
    selected: PartName | None
    explode: Annotated[FiniteFloat, Field(ge=0, le=1)]
    section: bool
    axis: Literal["x", "y", "z"]
    cut: Annotated[FiniteFloat, Field(ge=0, le=100)]
    mode: Literal["realistic", "clay", "wireframe", "xray", "edges"]
    preset: Literal["original", "steel", "aluminum", "brass", "plastic", "carbon"]
    grid: bool

    @field_validator("camera", "target")
    @classmethod
    def bounded_camera(cls, value: list[float]) -> list[float]:
        if any(abs(n) > 10_000 for n in value):
            raise ValueError("Invalid camera position")
        return value

    @field_validator("hidden")
    @classmethod
    def unique_hidden(cls, value: list[str]) -> list[str]:
        return list(dict.fromkeys(value))


class SaveView(BaseModel):
    model_config = ConfigDict(strict=True)
    state: ViewState
    title: str | None = None
    versionId: str | None = None
    opening: bool = False
    shared: bool = False


class ModelEdits(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=140)] | None = None
    description: Annotated[str, StringConstraints(max_length=5_000)] | None = None
    visibility: VISIBILITY | None = None


class AnnotationInput(BaseModel):
    model_config = ConfigDict(strict=True)
    position: Vec3
    normal: Vec3 | None = None
    camera_view: Vec3
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2_000)]


class FinalizeInput(BaseModel):
    model_config = ConfigDict(strict=True)
    id: str
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=140)]
    description: str | None = None
    tags: list[str] = Field(default_factory=list)
    visibility: VISIBILITY
    tri_count: Annotated[int, Field(ge=0, le=2**53 - 1)] = 0
    part_count: Annotated[int, Field(ge=0, le=2**31 - 1)] = 0
    bbox: Vec3 | None = None


def extension(name: str) -> str:
    return name.rsplit(".", 1)[-1].upper()


def file_size(size: object) -> int:
    if type(size) is not int or size <= 0:
        raise ApiError(400, "The file is empty or its size is invalid.")
    if size > MAX_MODEL_BYTES:
        raise ApiError(400, "This file exceeds the 100 MB limit.")
    return size


def _placement(value: object, limit: float) -> list[float | int]:
    if value is None:
        return [0, 0, 0]
    if (not isinstance(value, list) or len(value) != 3
            or any(type(n) not in (int, float) or not -limit <= n <= limit for n in value)):
        raise ApiError(400, "Invalid assembly placement.")
    return value


def validate_sources(files: object) -> list[dict]:
    if not isinstance(files, list) or not 1 <= len(files) <= MAX_ASSEMBLY_FILES:
        raise ApiError(400, "Choose 1-32 files for an assembly.")
    sources = []
    for item in files:
        name = item.get("name") if isinstance(item, dict) else None
        if not isinstance(name, str) or len(name) > 180 or re.search(r"[\x00-\x1f\ud800-\udfff/\\]", name):
            raise ApiError(400, "Invalid source filename.")
        fmt = extension(name)
        if fmt not in FORMATS:
            raise ApiError(400, "Unsupported format. Choose STEP, IGES, BREP, STL, OBJ, PLY, 3MF, FBX or glTF. Export native Fusion archives to STEP first.")
        unit = item.get("unit")
        if unit is None:
            unit = "m" if fmt in {"GLB", "GLTF"} else "mm"
        if unit not in ("mm", "m", "in"):
            raise ApiError(400, "Source units must be mm, m or in.")
        sources.append({"name": name, "size": file_size(item.get("size")), "unit": unit, "format": fmt,
                        "translation": _placement(item.get("translation"), 1e6),
                        "rotation": _placement(item.get("rotation"), 36_000)})
    if sum(file["size"] for file in sources) > MAX_MODEL_BYTES:
        raise ApiError(400, "Assembly source files must total 100 MB or less.")
    return sources


def validate_signature(fmt: str, header: bytes, size: int) -> None:
    """Check only format magic/structure in a bounded header, not full-file safety."""
    if fmt == "PNG":
        if not header.startswith(PNG_SIGNATURE):
            raise ApiError(400, "Invalid thumbnail bytes.")
        return
    raw = header.decode("utf-8-sig", errors="replace")
    text = raw.lstrip()
    match fmt:
        case "STEP" | "STP":
            valid = text.startswith("ISO-10303-21;")
        case "IGES" | "IGS":
            valid = re.search(r"^.{72}S\s*\d", raw, re.M) is not None
        case "BREP":
            valid = "DBRep_DrawableShape" in text or "CASCADE Topology V" in text
        case "GLB":
            valid = len(header) >= 12 and struct.unpack_from("<4sII", header) == (b"glTF", 2, size)
        case "GLTF":
            valid = text.startswith("{") and all(re.search(p, text) for p in (r'"asset"\s*:', r'"version"\s*:\s*"2'))
        case "STL":
            valid = ((text.startswith("solid") and re.search(r"facet\s+normal", text))
                     or (len(header) >= 84 and 84 + 50 * struct.unpack_from("<I", header, 80)[0] == size))
        case "OBJ":
            valid = re.search(r"^(v|vn|vt|f|o|g|mtllib)\s+", text, re.M) is not None
        case "PLY":
            valid = text.startswith("ply") and re.search(r"format (ascii|binary_little_endian|binary_big_endian)", text)
        case "3MF":
            valid = header.startswith(b"PK\x03\x04")
        case "FBX":
            valid = text.startswith("Kaydara FBX Binary") or re.search(r"FBXHeaderExtension\s*:|; FBX", text)
        case _:
            valid = False
    if not valid:
        raise ApiError(400, f"The file contents do not match the .{fmt.lower()} extension, or the file is damaged.")
