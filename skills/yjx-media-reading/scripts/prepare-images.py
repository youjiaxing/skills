#!/usr/bin/env python3
"""Prepare local model inputs without overwriting source images or calling a model."""
import argparse
import hashlib
import io
import json
import math
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile

try:
    from PIL import Image, ImageDraw, ImageFont, ImageOps
except ImportError:
    Image = None
    ImageDraw = None
    ImageFont = None
    ImageOps = None

DEFAULT_LONG_HEIGHT = 3000
DEFAULT_LONG_ASPECT = 2.5
DEFAULT_TILE_HEIGHT = 1800
DEFAULT_TILE_OVERLAP = 100
DEFAULT_CONTACT_MAX_PER_SHEET = 9
DEFAULT_CONTACT_CELL_SIZE = 480
DEFAULT_COMPARE_CELL_SIZE = 960
MIN_CELL_SIZE = 128

FONT_CANDIDATES = (
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/arial.ttf",
)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def describe(data):
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        return {
            "format": image.format,
            "width": image.width,
            "height": image.height,
            "mode": image.mode,
            "frames": getattr(image, "n_frames", 1),
            "orientation": image.getexif().get(274, 1),
            "icc": image.info.get("icc_profile"),
            "gamma": image.info.get("gamma"),
            "chromaticity": image.info.get("chromaticity"),
            "srgb": image.info.get("srgb"),
            "opaque": image.convert("RGBA").getextrema()[3] == (255, 255),
            "bits": getattr(image, "bits", None),
        }


def effective_dimensions(info):
    width, height = info["width"], info["height"]
    if info.get("orientation") in (5, 6, 7, 8):
        return height, width
    return width, height


def needs_transpose(info):
    return info.get("orientation") not in (None, 1)


def open_working_image(data, info, *, allow_transpose=True):
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        transposed = False
        if allow_transpose and needs_transpose(info):
            working = ImageOps.exif_transpose(image)
            transposed = True
        else:
            working = image.copy()
        return working, transposed


def save_png_bytes(image, icc=None):
    buf = io.BytesIO()
    kwargs = {"format": "PNG"}
    if icc:
        kwargs["icc_profile"] = icc
    image.save(buf, **kwargs)
    return buf.getvalue()


def ineligible(data, info, *, allow_transpose=True):
    if info["frames"] != 1:
        return "animated_or_multiframe"
    if info["format"] not in ("PNG", "JPEG"):
        return "unsupported_format"
    if not info["opaque"]:
        return "transparency"
    if info["format"] == "PNG" and data[24] != 8:
        return "unsupported_bit_depth"
    if info["format"] == "JPEG" and info["bits"] != 8:
        return "unsupported_bit_depth"
    if info["mode"] not in ("RGB", "RGBA", "L", "LA", "P"):
        return "unsupported_color_mode"
    if not allow_transpose and needs_transpose(info):
        return "exif_orientation"
    # WebP carries ICC but not arbitrary PNG gamma/chromaticity chunks.
    if not info["icc"] and info["srgb"] is None and (
        info["gamma"] is not None or info["chromaticity"] is not None
    ):
        return "unsupported_color_metadata"
    return None


def validate_tile_args(tile_height, tile_overlap):
    if not isinstance(tile_height, int) or isinstance(tile_height, bool) or tile_height <= 0:
        raise ValueError("invalid_tile_height")
    if (
        not isinstance(tile_overlap, int)
        or isinstance(tile_overlap, bool)
        or tile_overlap < 0
        or tile_overlap >= tile_height
    ):
        raise ValueError("invalid_tile_overlap")


def should_tile_image(info, *, tile_height=DEFAULT_TILE_HEIGHT, no_tile=False, allow_transpose=True):
    if no_tile or info["frames"] != 1:
        return False
    if not allow_transpose and needs_transpose(info):
        return False
    width, height = effective_dimensions(info) if allow_transpose else (info["width"], info["height"])
    return (
        width > 0
        and height > max(DEFAULT_LONG_HEIGHT, tile_height)
        and (height / width) > DEFAULT_LONG_ASPECT
    )


def is_ultra_long(info, *, allow_transpose=True):
    if info["frames"] != 1:
        return False
    width, height = effective_dimensions(info) if allow_transpose else (info["width"], info["height"])
    return width > 0 and height > DEFAULT_LONG_HEIGHT and (height / width) > DEFAULT_LONG_ASPECT


def verify_tile_ranges(ranges, height):
    if not ranges or ranges[0][0] != 0 or ranges[-1][1] != height:
        raise ValueError("tile_coverage_incomplete")
    for idx, (y_start, y_end, _) in enumerate(ranges):
        if not (0 <= y_start < y_end <= height):
            raise ValueError("tile_range_invalid")
        if idx > 0:
            prev_start, prev_end, _ = ranges[idx - 1]
            if y_start <= prev_start or y_end <= prev_end or y_start > prev_end:
                raise ValueError("tile_sequence_invalid")


def compute_tile_ranges(image, *, tile_height=DEFAULT_TILE_HEIGHT, tile_overlap=DEFAULT_TILE_OVERLAP):
    validate_tile_args(tile_height, tile_overlap)
    width, height = image.size
    if height <= tile_height:
        return [(0, height, "full")]
    raw = image.convert("L").tobytes()
    row_range = []
    row_mean = []
    for y in range(height):
        row = raw[y * width : (y + 1) * width]
        row_range.append(max(row) - min(row))
        row_mean.append(sum(row) / width)

    ranges = []
    y_start = 0
    while y_start < height:
        if y_start + tile_height + tile_overlap >= height:
            ranges.append((y_start, height, "end"))
            break
        target_end = y_start + tile_height
        prev_end = ranges[-1][1] if ranges else 0
        half_band = min(250, max(tile_overlap + 20, tile_height // 5))
        search_min = max(y_start + tile_overlap + 1, prev_end + 1, target_end - half_band)
        search_max = min(height - 1, target_end + half_band)

        best_cut = None
        best_score = None
        if search_min < search_max:
            runs = []
            run_start = None
            for y in range(search_min, search_max + 1):
                if row_range[y] <= 12:
                    if run_start is None:
                        run_start = y
                elif run_start is not None:
                    runs.append((run_start, y))
                    run_start = None
            if run_start is not None:
                runs.append((run_start, search_max + 1))

            for r0, r1 in runs:
                band_len = r1 - r0
                if band_len < 3:
                    continue
                band_mean = sum(row_mean[r0:r1]) / band_len
                ctx_start = max(y_start, r0 - 80)
                ctx_end = min(height, r1 + 80)
                has_before = any(
                    row_range[y] > 16 or abs(row_mean[y] - band_mean) > 16
                    for y in range(ctx_start, r0)
                )
                has_after = any(
                    row_range[y] > 16 or abs(row_mean[y] - band_mean) > 16
                    for y in range(r1, ctx_end)
                )
                if not (has_before and has_after):
                    continue
                center = (r0 + r1) // 2
                if center <= max(y_start, prev_end) or center >= height:
                    continue
                score = (min(band_len, 40) * 8) - abs(center - target_end)
                if best_score is None or score > best_score:
                    best_score = score
                    best_cut = center

        if best_cut is not None:
            ranges.append((y_start, best_cut, "whitespace"))
            y_start = best_cut
        else:
            y_end = min(height, target_end)
            ranges.append((y_start, y_end, "overlap"))
            next_start = y_end - tile_overlap
            if next_start <= y_start:
                next_start = y_end
            y_start = next_start

    verify_tile_ranges(ranges, height)
    return ranges


def publish_exclusive(candidate, destination, expected_bytes, source=None):
    if source is not None and destination == source:
        return False
    candidate.chmod(0o600)
    try:
        # Exclusive publication: never replace an existing file, symlink or source.
        os.link(candidate, destination)
    except FileExistsError:
        if (
            destination.is_symlink()
            or not destination.is_file()
            or destination.read_bytes() != expected_bytes
        ):
            return False
    return True


def encode_verified_webp(
    encoder,
    snapshot_bytes,
    snapshot_ext,
    work_dir,
    *,
    expected_size,
    expected_icc,
    timeout,
    max_bytes=None,
    name_prefix="input",
):
    snapshot = Path(work_dir) / f"{name_prefix}.{snapshot_ext}"
    snapshot.write_bytes(snapshot_bytes)
    candidate = Path(work_dir) / f"{name_prefix}.webp"
    command = [
        encoder,
        "-quiet",
        "-q",
        "95",
        "-m",
        "4",
        "-sharp_yuv",
        "-metadata",
        "all",
        str(snapshot),
        "-o",
        str(candidate),
    ]
    try:
        completed = subprocess.run(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return None, None, None, "encoder_timeout"
    if completed.returncode != 0 or not candidate.is_file():
        return None, None, None, "encoder_failed"
    encoded = candidate.read_bytes()
    try:
        output_info = describe(encoded)
    except Exception:
        return None, None, None, "output_decode_failed"
    if (
        output_info["format"] != "WEBP"
        or output_info["frames"] != 1
        or not output_info["opaque"]
        or (output_info["width"], output_info["height"]) != expected_size
        or output_info["orientation"] not in (None, 1)
        or output_info["icc"] != expected_icc
    ):
        return None, None, None, "output_metadata_mismatch"
    if not encoded or (max_bytes is not None and len(encoded) >= max_bytes):
        return None, None, None, "not_smaller"
    return candidate, encoded, output_info, "smaller_verified_webp"


def prepare(
    source_path,
    output_dir,
    *,
    original=False,
    cwebp="cwebp",
    timeout=60,
    tile_height=DEFAULT_TILE_HEIGHT,
    tile_overlap=DEFAULT_TILE_OVERLAP,
    no_tile=False,
):
    validate_tile_args(tile_height, tile_overlap)
    source = Path(source_path).expanduser().resolve()
    if not stat.S_ISREG(source.stat().st_mode):
        raise ValueError("source_not_regular_file")
    data = source.read_bytes()
    if not data:
        raise ValueError("empty_source")
    source_info = {"path": str(source), "sha256": digest(data), "bytes": len(data)}
    result = {
        "source": source_info,
        "input": dict(source_info),
        "tiles": [],
        "decision": "original",
        "reason": None,
        "verified": False,
    }
    if Image is None:
        result["reason"] = "pillow_unavailable"
        return result
    try:
        info = describe(data)
    except Exception as error:
        raise ValueError("image_decode_failed") from error
    source_info.update({key: info[key] for key in ("format", "width", "height")})
    result["input"] = dict(source_info)
    result["verified"] = True

    def unchanged():
        if digest(source.read_bytes()) != source_info["sha256"]:
            raise ValueError("source_changed_during_preparation")

    directory = Path(output_dir).expanduser().resolve()
    allow_transpose = not original
    ineligible_reason = "original_requested" if original else ineligible(data, info, allow_transpose=True)
    can_safely_transpose = allow_transpose and (ineligible_reason in (None, "transparency"))
    transposed_needed = can_safely_transpose and needs_transpose(info)
    will_tile = should_tile_image(
        info,
        tile_height=tile_height,
        no_tile=no_tile,
        allow_transpose=can_safely_transpose,
    )
    encoder = None if (original or ineligible_reason) else shutil.which(cwebp)

    def build_tiles(work_dir):
        if not will_tile:
            return []
        working, was_transposed = open_working_image(data, info, allow_transpose=can_safely_transpose)
        try:
            ranges = compute_tile_ranges(
                working, tile_height=tile_height, tile_overlap=tile_overlap
            )
            published = []
            can_compress_tiles = (not original) and (ineligible_reason is None) and bool(encoder)
            for idx, (y_start, y_end, cut_mode) in enumerate(ranges):
                tile_img = working.crop((0, y_start, working.width, y_end))
                tile_png = save_png_bytes(tile_img, icc=info["icc"])
                tile_bytes = tile_png
                tile_format = "PNG"
                tile_ext = "png"
                tile_candidate = Path(work_dir) / f"tile-{idx:02d}.png"
                tile_candidate.write_bytes(tile_png)

                if can_compress_tiles:
                    webp_candidate, webp_bytes, _, _ = encode_verified_webp(
                        encoder,
                        tile_png,
                        "png",
                        work_dir,
                        expected_size=tile_img.size,
                        expected_icc=info["icc"],
                        timeout=timeout,
                        max_bytes=len(tile_png),
                        name_prefix=f"tile-{idx:02d}",
                    )
                    if webp_candidate is not None:
                        tile_candidate = webp_candidate
                        tile_bytes = webp_bytes
                        tile_format = "WEBP"
                        tile_ext = "q95.webp"

                tile_name = f"{source_info['sha256']}.tile-{idx:02d}-{y_start}-{y_end}.{tile_ext}"
                tile_dest = directory / tile_name
                if not publish_exclusive(tile_candidate, tile_dest, tile_bytes, source):
                    return None
                item = {
                    "index": idx,
                    "path": str(tile_dest),
                    "sha256": digest(tile_bytes),
                    "bytes": len(tile_bytes),
                    "format": tile_format,
                    "width": working.width,
                    "height": y_end - y_start,
                    "y_start": y_start,
                    "y_end": y_end,
                    "cut": cut_mode,
                }
                if was_transposed:
                    item["transposed"] = True
                published.append(item)
            verify_tile_ranges(
                [(item["y_start"], item["y_end"], item["cut"]) for item in published],
                working.height,
            )
            return published
        finally:
            working.close()

    def publish_transposed_fallback(work_dir):
        working, _ = open_working_image(data, info, allow_transpose=True)
        try:
            transposed_bytes = save_png_bytes(working, icc=info["icc"])
            candidate = Path(work_dir) / "transposed.png"
            candidate.write_bytes(transposed_bytes)
            destination = directory / f"{source_info['sha256']}.transposed.png"
            if not publish_exclusive(candidate, destination, transposed_bytes, source):
                return False
            unchanged()
            result.update(
                {
                    "decision": "transposed",
                    "reason": "exif_transposed",
                    "input": {
                        "path": str(destination),
                        "sha256": digest(transposed_bytes),
                        "bytes": len(transposed_bytes),
                        "format": "PNG",
                        "width": working.width,
                        "height": working.height,
                        "transposed": True,
                    },
                }
            )
            return True
        finally:
            working.close()

    # Tiled images: skip redundant full-image WebP encoding; compress each tile directly.
    if will_tile:
        unchanged()
        try:
            directory.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".image-reading-", dir=directory) as tmp:
                tiles = build_tiles(tmp)
        except OSError:
            unchanged()
            result["reason"] = "output_or_encoder_unavailable"
            return result
        if tiles is None:
            result["reason"] = "output_conflict"
            return result
        unchanged()
        result["tiles"] = tiles
        if original:
            result["reason"] = "original_requested"
        elif ineligible_reason:
            result["reason"] = ineligible_reason
        elif not encoder:
            result["reason"] = "encoder_unavailable"
        else:
            result["reason"] = "tiled_source"
        return result

    # Non-tiled original or ineligible images (still transpose rotated non-original copies).
    if ineligible_reason:
        unchanged()
        if transposed_needed:
            try:
                directory.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(prefix=".image-reading-", dir=directory) as work:
                    if not publish_transposed_fallback(work):
                        result["reason"] = "output_conflict"
                        return result
                    return result
            except OSError:
                unchanged()
                result["reason"] = "output_or_encoder_unavailable"
                return result
        result["reason"] = ineligible_reason
        return result

    if not encoder:
        unchanged()
        if transposed_needed:
            try:
                directory.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(prefix=".image-reading-", dir=directory) as work:
                    if not publish_transposed_fallback(work):
                        result["reason"] = "output_conflict"
                        return result
                    return result
            except OSError:
                unchanged()
                result["reason"] = "output_or_encoder_unavailable"
                return result
        result["reason"] = "encoder_unavailable"
        return result

    try:
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".image-reading-", dir=directory) as work:
            if transposed_needed:
                working, _ = open_working_image(data, info, allow_transpose=True)
                try:
                    snapshot_bytes = save_png_bytes(working, icc=info["icc"])
                    expected_size = working.size
                finally:
                    working.close()
                snapshot_ext = "png"
                # Keep transposed WebP whenever it beats the transposed PNG copy.
                max_bytes = len(snapshot_bytes)
            else:
                snapshot_bytes = data
                snapshot_ext = "png" if info["format"] == "PNG" else "jpg"
                expected_size = (info["width"], info["height"])
                max_bytes = len(data)

            candidate, encoded, output_info, encode_reason = encode_verified_webp(
                encoder,
                snapshot_bytes,
                snapshot_ext,
                work,
                expected_size=expected_size,
                expected_icc=info["icc"],
                timeout=timeout,
                max_bytes=max_bytes,
                name_prefix="input",
            )
            if candidate is None:
                if transposed_needed:
                    if not publish_transposed_fallback(work):
                        result["reason"] = "output_conflict"
                        return result
                    return result
                unchanged()
                result["reason"] = encode_reason
                return result

            unchanged()
            suffix = ".transposed.q95.webp" if transposed_needed else ".q95.webp"
            destination = directory / (source_info["sha256"] + suffix)
            if not publish_exclusive(candidate, destination, encoded, source):
                result["reason"] = "output_conflict"
                return result
            unchanged()
            input_payload = {
                "path": str(destination),
                "sha256": digest(encoded),
                "bytes": len(encoded),
                "format": "WEBP",
                "width": output_info["width"],
                "height": output_info["height"],
            }
            if transposed_needed:
                input_payload["transposed"] = True
            result.update(
                {
                    "decision": "compressed",
                    "reason": "transposed_and_compressed_webp" if transposed_needed else "smaller_verified_webp",
                    "input": input_payload,
                }
            )
            return result
    except OSError:
        unchanged()
        result["reason"] = "output_or_encoder_unavailable"
        return result


def load_label_font(size):
    for font_path in FONT_CANDIDATES:
        if Path(font_path).is_file():
            try:
                return ImageFont.truetype(font_path, size=size)
            except OSError:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def fit_text(draw, text, font, max_width):
    if draw.textlength(text, font=font) <= max_width:
        return text
    ellipsis = "..."
    trimmed = text
    while len(trimmed) > 1 and draw.textlength(trimmed + ellipsis, font=font) > max_width:
        trimmed = trimmed[:-1]
    return trimmed + ellipsis


def compute_grid(count, mode):
    if mode == "compare":
        cols = 2
        rows = math.ceil(count / cols)
        return cols, rows
    cols = min(count, math.ceil(math.sqrt(count)))
    rows = math.ceil(count / cols)
    return cols, rows


def prepare_sheets(
    image_paths,
    output_dir,
    *,
    mode,
    cell_size=None,
    max_per_sheet=DEFAULT_CONTACT_MAX_PER_SHEET,
    labels=None,
    cwebp="cwebp",
    timeout=60,
):
    if mode not in ("contact", "compare"):
        raise ValueError("invalid_sheet_mode")
    if cell_size is None:
        cell_size = DEFAULT_COMPARE_CELL_SIZE if mode == "compare" else DEFAULT_CONTACT_CELL_SIZE
    if not isinstance(cell_size, int) or isinstance(cell_size, bool) or cell_size < MIN_CELL_SIZE:
        raise ValueError("invalid_cell_size")
    if not isinstance(max_per_sheet, int) or isinstance(max_per_sheet, bool) or max_per_sheet < 2:
        raise ValueError("invalid_max_per_sheet")
    if labels is not None and len(labels) != len(image_paths):
        raise ValueError("labels_count_mismatch")

    results = []
    if Image is None:
        for image_path in image_paths:
            results.append(
                {
                    "source": {"path": str(Path(image_path).expanduser().absolute())},
                    "input": None,
                    "tiles": [],
                    "decision": "rejected",
                    "reason": "pillow_unavailable",
                    "verified": False,
                }
            )
        return {"schema_version": 1, "mode": mode, "images": results, "sheets": [], "sheet_error": "pillow_unavailable"}, 1

    eligible = []
    has_rejected = False
    for idx, image_path in enumerate(image_paths):
        try:
            source = Path(image_path).expanduser().resolve()
            if not stat.S_ISREG(source.stat().st_mode):
                raise ValueError("source_not_regular_file")
            data = source.read_bytes()
            if not data:
                raise ValueError("empty_source")
            info = describe(data)
        except (OSError, ValueError) as error:
            has_rejected = True
            reason = str(error) if isinstance(error, ValueError) else "source_unavailable"
            results.append(
                {
                    "source": {"path": str(Path(image_path).expanduser().absolute())},
                    "input": None,
                    "tiles": [],
                    "decision": "rejected",
                    "reason": reason,
                    "verified": False,
                }
            )
            continue
        except Exception:
            has_rejected = True
            results.append(
                {
                    "source": {"path": str(Path(image_path).expanduser().absolute())},
                    "input": None,
                    "tiles": [],
                    "decision": "rejected",
                    "reason": "image_decode_failed",
                    "verified": False,
                }
            )
            continue

        source_info = {
            "path": str(source),
            "sha256": digest(data),
            "bytes": len(data),
            "format": info["format"],
            "width": info["width"],
            "height": info["height"],
        }
        if info["frames"] != 1:
            results.append(
                {
                    "source": source_info,
                    "input": dict(source_info),
                    "tiles": [],
                    "decision": "skipped",
                    "reason": "animated_or_multiframe",
                    "verified": True,
                }
            )
            continue
        if is_ultra_long(info, allow_transpose=True):
            results.append(
                {
                    "source": source_info,
                    "input": dict(source_info),
                    "tiles": [],
                    "decision": "skipped",
                    "reason": "ultra_long_image",
                    "verified": True,
                }
            )
            continue

        item_record = {
            "source": source_info,
            "input": dict(source_info),
            "tiles": [],
            "decision": "sheet_included",
            "reason": f"{mode}_sheet",
            "verified": True,
        }
        results.append(item_record)
        eligible.append(
            {
                "source_index": idx,
                "source": source,
                "source_info": source_info,
                "data": data,
                "info": info,
                "custom_label": labels[idx] if labels is not None else None,
            }
        )

    if mode == "compare" and not (2 <= len(eligible) <= 4):
        return {
            "schema_version": 1,
            "mode": mode,
            "images": results,
            "sheets": [],
            "sheet_error": "compare_requires_2_to_4_images",
        }, 1
    if mode == "contact" and len(eligible) < 2:
        return {
            "schema_version": 1,
            "mode": mode,
            "images": results,
            "sheets": [],
            "sheet_error": "insufficient_images",
        }, 1

    directory = Path(output_dir).expanduser().resolve()
    directory.mkdir(parents=True, exist_ok=True)
    encoder = shutil.which(cwebp)
    page_size = len(eligible) if mode == "compare" else max_per_sheet
    pages = [eligible[i : i + page_size] for i in range(0, len(eligible), page_size)]

    header_h = 34 if cell_size >= 400 else 28
    font_size = 18 if cell_size >= 400 else 14
    pad = 12
    gap = 10
    border_w = 2
    font = load_label_font(font_size)
    sheets = []

    try:
        with tempfile.TemporaryDirectory(prefix=".image-reading-", dir=directory) as work:
            for page_idx, page_items in enumerate(pages):
                prepared_cells = []
                for offset, entry in enumerate(page_items):
                    # Verify source did not change before rendering.
                    if digest(entry["source"].read_bytes()) != entry["source_info"]["sha256"]:
                        raise ValueError("source_changed_during_preparation")
                    working, was_transposed = open_working_image(
                        entry["data"], entry["info"], allow_transpose=True
                    )
                    try:
                        alpha_flattened = not entry["info"]["opaque"]
                        if alpha_flattened:
                            rgba = working.convert("RGBA")
                            bg = Image.new("RGBA", rgba.size, (229, 231, 235, 255))
                            rgb = Image.alpha_composite(bg, rgba).convert("RGB")
                        else:
                            rgb = working.convert("RGB")
                        scale = min(1.0, cell_size / max(rgb.width, rgb.height))
                        new_w = max(1, int(round(rgb.width * scale)))
                        new_h = max(1, int(round(rgb.height * scale)))
                        if (new_w, new_h) != rgb.size:
                            resized = rgb.resize((new_w, new_h), Image.Resampling.LANCZOS)
                        else:
                            resized = rgb.copy()
                    finally:
                        working.close()

                    cell_number = page_idx * page_size + offset + 1
                    raw_label = (
                        entry["custom_label"]
                        if entry["custom_label"] is not None
                        else entry["source"].name
                    )
                    label = f"[{cell_number:02d}] {raw_label}"
                    prepared_cells.append(
                        {
                            "cell": cell_number,
                            "label": label,
                            "source_index": entry["source_index"],
                            "source_path": entry["source_info"]["path"],
                            "source_sha256": entry["source_info"]["sha256"],
                            "transposed": was_transposed,
                            "alpha_flattened": alpha_flattened,
                            "image": resized,
                        }
                    )

                slot_w = max(c["image"].width for c in prepared_cells)
                slot_h = max(c["image"].height for c in prepared_cells)
                cols, rows = compute_grid(len(prepared_cells), mode)
                cell_w = slot_w + border_w * 2
                cell_h = header_h + slot_h + border_w * 2
                canvas_w = pad * 2 + cols * cell_w + (cols - 1) * gap
                canvas_h = pad * 2 + rows * cell_h + (rows - 1) * gap

                canvas = Image.new("RGB", (canvas_w, canvas_h), "#f8fafc")
                draw = ImageDraw.Draw(canvas)

                for pos, cell in enumerate(prepared_cells):
                    col = pos % cols
                    row = pos // cols
                    x0 = pad + col * (cell_w + gap)
                    y0 = pad + row * (cell_h + gap)
                    x1 = x0 + cell_w - 1
                    y1 = y0 + cell_h - 1

                    draw.rectangle((x0, y0, x1, y1), fill="#e5e7eb", outline="#94a3b8", width=border_w)
                    draw.rectangle(
                        (x0 + border_w, y0 + border_w, x1 - border_w, y0 + border_w + header_h - 1),
                        fill="#1f2937",
                    )
                    shown_label = fit_text(draw, cell["label"], font, max(20, slot_w - 14))
                    text_y = y0 + border_w + max(2, (header_h - font_size) // 2 - 1)
                    draw.text((x0 + border_w + 8, text_y), shown_label, fill="#ffffff", font=font)

                    img = cell["image"]
                    img_x = x0 + border_w + (slot_w - img.width) // 2
                    img_y = y0 + border_w + header_h + (slot_h - img.height) // 2
                    canvas.paste(img, (img_x, img_y))
                    img.close()

                png_bytes = save_png_bytes(canvas)
                sheet_bytes = png_bytes
                sheet_format = "PNG"
                sheet_ext = "png"
                candidate = Path(work) / f"sheet-{page_idx:02d}.png"
                candidate.write_bytes(png_bytes)

                if encoder:
                    webp_candidate, webp_bytes, _, _ = encode_verified_webp(
                        encoder,
                        png_bytes,
                        "png",
                        work,
                        expected_size=canvas.size,
                        expected_icc=None,
                        timeout=timeout,
                        max_bytes=len(png_bytes),
                        name_prefix=f"sheet-{page_idx:02d}",
                    )
                    if webp_candidate is not None:
                        candidate = webp_candidate
                        sheet_bytes = webp_bytes
                        sheet_format = "WEBP"
                        sheet_ext = "q95.webp"

                key_payload = {
                    "mode": mode,
                    "page": page_idx,
                    "cell_size": cell_size,
                    "cells": [(c["source_sha256"], c["label"]) for c in prepared_cells],
                }
                sheet_key = hashlib.sha256(
                    json.dumps(key_payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
                ).hexdigest()[:24]
                dest = directory / f"sheet-{mode}-{page_idx:02d}-{sheet_key}.{sheet_ext}"
                if not publish_exclusive(candidate, dest, sheet_bytes):
                    return {
                        "schema_version": 1,
                        "mode": mode,
                        "images": results,
                        "sheets": sheets,
                        "sheet_error": "output_conflict",
                    }, 1

                # Re-verify sources after publication.
                for entry in page_items:
                    if digest(entry["source"].read_bytes()) != entry["source_info"]["sha256"]:
                        raise ValueError("source_changed_during_preparation")

                sheets.append(
                    {
                        "sheet_index": page_idx,
                        "mode": mode,
                        "path": str(dest),
                        "sha256": digest(sheet_bytes),
                        "bytes": len(sheet_bytes),
                        "format": sheet_format,
                        "width": canvas.width,
                        "height": canvas.height,
                        "grid": [cols, rows],
                        "alpha_flattened": any(c["alpha_flattened"] for c in prepared_cells),
                        "cells": [
                            {
                                "cell": c["cell"],
                                "label": c["label"],
                                "source_index": c["source_index"],
                                "source_path": c["source_path"],
                                "source_sha256": c["source_sha256"],
                                "transposed": c["transposed"],
                                "alpha_flattened": c["alpha_flattened"],
                            }
                            for c in prepared_cells
                        ],
                    }
                )
    except (OSError, ValueError) as error:
        reason = str(error) if isinstance(error, ValueError) else "output_or_encoder_unavailable"
        return {
            "schema_version": 1,
            "mode": mode,
            "images": results,
            "sheets": sheets,
            "sheet_error": reason,
        }, 1

    return {
        "schema_version": 1,
        "mode": mode,
        "images": results,
        "sheets": sheets,
    }, (1 if has_rejected else 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", required=True, help="Caller-owned private runtime directory")
    parser.add_argument("--original", action="store_true", help="Task explicitly requires original bytes")
    parser.add_argument("--cwebp", default="cwebp", help="Encoder executable on PATH or absolute path")
    parser.add_argument("--timeout", type=float, default=60, help="Per-image encoder timeout in seconds")
    parser.add_argument("--tile-height", type=int, default=DEFAULT_TILE_HEIGHT, help="Target vertical tile height in pixels")
    parser.add_argument("--tile-overlap", type=int, default=DEFAULT_TILE_OVERLAP, help="Fallback overlap between vertical tiles in pixels")
    parser.add_argument("--no-tile", action="store_true", help="Disable automatic tiling for ultra-long images")
    parser.add_argument("--sheet", choices=("contact", "compare"), help="Compose multiple images into labeled contact or comparison sheets")
    parser.add_argument("--cell-size", type=int, default=None, help="Max pixel side per sheet cell (default 480 for contact, 960 for compare)")
    parser.add_argument("--max-per-sheet", type=int, default=DEFAULT_CONTACT_MAX_PER_SHEET, help="Max images per contact sheet page")
    parser.add_argument("--labels", nargs="+", default=None, help="Optional per-image short labels for --sheet mode")
    parser.add_argument("images", nargs="+")
    args = parser.parse_args()
    if not 0 < args.timeout < float("inf"):
        parser.error("--timeout must be finite and positive")
    if args.sheet:
        if args.original:
            parser.error("--original cannot be combined with --sheet")
        try:
            payload, code = prepare_sheets(
                args.images,
                args.output_dir,
                mode=args.sheet,
                cell_size=args.cell_size,
                max_per_sheet=args.max_per_sheet,
                labels=args.labels,
                cwebp=args.cwebp,
                timeout=args.timeout,
            )
        except ValueError as error:
            parser.error(str(error))
        print(json.dumps(payload, ensure_ascii=False))
        return code
    if args.labels is not None or args.cell_size is not None:
        parser.error("--labels and --cell-size require --sheet")
    try:
        validate_tile_args(args.tile_height, args.tile_overlap)
    except ValueError as error:
        parser.error(str(error))
    results = []
    for image in args.images:
        try:
            results.append(
                prepare(
                    image,
                    args.output_dir,
                    original=args.original,
                    cwebp=args.cwebp,
                    timeout=args.timeout,
                    tile_height=args.tile_height,
                    tile_overlap=args.tile_overlap,
                    no_tile=args.no_tile,
                )
            )
        except (OSError, ValueError) as error:
            # No image payload, EXIF, encoder log or source contents in stdout.
            reason = str(error) if isinstance(error, ValueError) else "source_unavailable"
            results.append({"source": {"path": str(Path(image).expanduser().absolute())},
                            "input": None, "tiles": [], "decision": "rejected", "reason": reason,
                            "verified": False})
    print(json.dumps({"schema_version": 1, "images": results}, ensure_ascii=False))
    return 1 if any(item["decision"] == "rejected" for item in results) else 0


if __name__ == "__main__":
    raise SystemExit(main())
