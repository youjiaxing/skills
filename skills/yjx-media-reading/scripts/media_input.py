"""Local, task-scoped audio/video inputs. No model calls or network sources."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import subprocess
import tempfile

FULL_VALIDATE_MAX_SEC = 60.0
SAMPLE_WINDOW_SEC = 2.0
ANIMATED_CODECS = {"gif", "apng", "webp"}


def identity(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return dict(path=str(path), bytes=path.stat().st_size, sha256=h.hexdigest())


# Exclude playlists, concat scripts and external protocols even for probes.
LOCAL = ["-protocol_whitelist", "file", "-format_whitelist",
         "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,gif,apng,ogg,wav,mp3,flac,aac,aiff,mpeg,mpegts"]


def run(command):
    result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False)
    if result.returncode != 0:
        raise ValueError(f"{command[0]} failed to decode or process local media")
    return result.stdout


def probe(path, *options):
    return json.loads(run(["ffprobe", "-v", "error", *LOCAL, *options,
                           "-of", "json", "-i", str(path)]))


def streams(path):
    info = probe(path, "-show_entries",
                 "stream=index,codec_type,codec_name,start_time,duration,nb_frames,sample_rate,channels,"
                 "width,height,pix_fmt,color_transfer:stream_disposition=attached_pic:"
                 "stream_side_data=rotation:format=duration,start_time")
    video = [s for s in info["streams"] if s["codec_type"] == "video"
             and not s["disposition"]["attached_pic"]]
    audio = [s for s in info["streams"] if s["codec_type"] == "audio"]
    return info["format"], video, audio


def display_dimensions(stream):
    width, height = int(stream["width"]), int(stream["height"])
    rotation = 0
    for side_data in stream.get("side_data_list", []):
        if "rotation" in side_data:
            rotation = abs(int(round(float(side_data["rotation"])))) % 360
            break
    if rotation in (90, 270):
        return height, width
    return width, height


def target_box(stream):
    disp_w, disp_h = display_dimensions(stream)
    return (720, 1280) if disp_h > disp_w else (1280, 720)


def timeline(path, stream, interval=None):
    limits = []
    if interval:
        lo, hi = interval
        # Seek to a preceding keyframe. Include a frame beyond the requested end.
        limits = ["-read_intervals", f"{max(0, lo-1):.6f}%{hi+1:.6f}"]
    frames = probe(path, *limits, "-select_streams", str(stream["index"]), "-show_frames",
                   "-show_entries", "frame=best_effort_timestamp_time,duration_time,pkt_duration_time")["frames"]
    pts = [float(f["best_effort_timestamp_time"]) for f in frames]
    if not pts or any(b <= a for a, b in zip(pts, pts[1:])):
        raise ValueError("missing or non-monotonic frame timestamps")
    end = float(stream.get("duration", 0)) + pts[0]
    result = []
    for i, (t, frame) in enumerate(zip(pts, frames)):
        next_t = pts[i+1] if i+1 < len(pts) else end
        dur = float(frame.get("duration_time", frame.get("pkt_duration_time", next_t - t)))
        if dur <= 0:
            raise ValueError("unknown frame duration")
        result.append((t, dur))
    return result


def audio_bounds(path, stream):
    start = float(stream.get("start_time", 0))
    if "duration" in stream:
        return start, start + float(stream["duration"])
    packets = probe(path, "-select_streams", str(stream["index"]), "-show_packets",
                    "-show_entries", "packet=pts_time,duration_time")["packets"]
    last = packets[-1]
    return float(packets[0]["pts_time"]), float(last["pts_time"]) + float(last["duration_time"])


def validate_video(path, wanted, stream, origin):
    actual = timeline(path, stream)
    if len(wanted) != len(actual):
        raise ValueError("frame count changed")
    for (t, dur), (u, span) in zip(wanted, actual):
        if abs(t - origin - u) > .001 or abs(dur - span) > .001:
            raise ValueError("frame timing changed")
    return dict(frames=len(actual), width=stream["width"], height=stream["height"],
                first_sec=actual[0][0], end_sec=sum(actual[-1]), validation="full")


def validate_video_sampled(src, dst, src_stream, dst_stream, origin, stop):
    src_dur = stop - origin
    dst_dur = float(dst_stream.get("duration", 0))
    if dst_dur <= 0 or abs(dst_dur - src_dur) > 0.1:
        raise ValueError("video duration changed")
    # Verify full stream decodes without errors.
    run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", *LOCAL, "-i", str(dst),
         "-map", "0:v:0", "-f", "null", "-"])
    span = min(SAMPLE_WINDOW_SEC, src_dur / 3.0)
    mid_lo = max(0.0, (src_dur - span) / 2.0)
    end_lo = max(0.0, src_dur - span)
    windows = [(0.0, span), (mid_lo, mid_lo + span), (end_lo, src_dur)]
    checked = []
    for w_lo, w_hi in windows:
        src_frames = timeline(src, src_stream, (origin + w_lo, origin + w_hi))
        wanted = [(t - origin, d) for t, d in src_frames if origin + w_lo <= t < origin + w_hi]
        if not wanted:
            raise ValueError("sampled source window empty")
        first_t, last_t = wanted[0][0], wanted[-1][0]
        dst_frames = timeline(dst, dst_stream, (max(0.0, first_t - 0.05), last_t + 0.05))
        actual = [(u, d) for u, d in dst_frames if first_t - 0.002 <= u <= last_t + 0.002]
        if len(wanted) != len(actual):
            raise ValueError("sampled frame count changed")
        for (t_rel, dur), (u, frame_dur) in zip(wanted, actual):
            if abs(t_rel - u) > .001 or abs(dur - frame_dur) > .001:
                raise ValueError("sampled frame timing changed")
        checked.append([round(w_lo, 3), round(w_hi, 3)])
    nb_frames = int(dst_stream["nb_frames"]) if dst_stream.get("nb_frames", "").isdigit() else None
    result = dict(
        frames=nb_frames,
        width=dst_stream["width"],
        height=dst_stream["height"],
        first_sec=float(dst_stream.get("start_time", 0)),
        end_sec=float(dst_stream.get("start_time", 0)) + dst_dur,
        validation="sampled",
        sampled_windows_sec=checked,
    )
    return result


def validate_audio(src, dst, audio, encoded, origin, stop):
    if len(audio) != len(encoded):
        raise ValueError("audio stream count changed")
    summary = []
    for a, b in zip(audio, encoded):
        if any(a[k] != b[k] for k in ("channels", "sample_rate")):
            raise ValueError("audio channels or sample rate changed")
        t, end = audio_bounds(src, a)
        u, last = audio_bounds(dst, b)
        if (min(end, stop) <= max(t, origin) or abs(u - max(0, t-origin)) > .001
                or abs(last - (min(end, stop)-origin)) > .001 + 1024/int(a["sample_rate"])):
            raise ValueError("audio interval or sync changed")
        summary.append(dict(codec=b["codec_name"], channels=b["channels"], first_sec=u, end_sec=last))
    return summary


def convert(kind, path, dst, args):
    fmt, videos, audio = streams(path)
    start = float(fmt.get("start_time", 0))
    origin = start
    stop = start + float(fmt.get("duration", "inf"))
    clip = args.clip
    if clip:
        lo, hi = clip
        if not (0 <= lo < hi and math.isfinite(hi) and start + hi <= stop + .001):
            raise ValueError("invalid clip range")
        origin, stop = start + lo, start + hi
    opts = []
    wanted = []
    use_full_validation = True
    src_video = None
    if kind == "video":
        if len(videos) != 1:
            raise ValueError("need exactly one moving video stream")
        v = videos[0]
        src_video = v
        if v.get("color_transfer") in ("smpte2084", "arib-std-b67"):
            raise ValueError("HDR requires original")
        is_animated = (
            v.get("codec_name") in ANIMATED_CODECS
            or path.suffix.lower() in (".gif", ".apng")
        )
        duration = stop - origin
        use_full_validation = bool(clip) or is_animated or not math.isfinite(duration) or duration <= FULL_VALIDATE_MAX_SEC
        if use_full_validation:
            frames = timeline(path, v, (origin, stop) if clip else None)
            wanted = [(t, d) for t, d in frames if not clip or (t < stop and t+d > origin)]
            if not wanted or (clip and (wanted[0][0] > origin + .001 or sum(wanted[-1]) < stop - .001)):
                raise ValueError("cannot verify full clip coverage")
            if clip:
                origin, stop = wanted[0][0], sum(wanted[-1])
        opts += ["-map", f"0:{v['index']}", "-c:v", "libx264", "-preset", "fast",
                 "-crf", "18" if args.native else "26", "-pix_fmt", "yuv420p",
                 "-fps_mode", "passthrough", "-enc_time_base:v", "1:1000000", "-bf", "0"]
        if not args.native:
            max_w, max_h = target_box(v)
            opts += ["-vf", f"scale=w='min({max_w},iw)':h='min({max_h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"]
    elif not audio:
        raise ValueError("no audio stream")
    if audio:
        copy = kind == "video" and not clip and all(a["codec_name"] == "aac" for a in audio)
        opts += ["-map", "0:a", "-c:a", "copy"] if copy else ["-map", "0:a", "-c:a", "aac", "-b:a", "128k"]
    seek = ["-ss", f"{origin-start:.6f}"] if clip else []
    length = ["-t", f"{stop-origin:.6f}"] if clip else []
    run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", *LOCAL, *seek, "-i", str(path),
         *length, *opts, "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", str(dst)])
    _, encoded, tracks = streams(dst)
    video = None
    if kind == "video":
        if use_full_validation:
            video = validate_video(dst, wanted, encoded[0], origin)
        else:
            video = validate_video_sampled(path, dst, src_video, encoded[0], origin, stop)
        if args.native and sorted((video["width"], video["height"])) != sorted((src_video["width"], src_video["height"])):
            raise ValueError("native dimensions changed")
    sound = validate_audio(path, dst, audio, tracks, origin, stop)
    if sound:
        run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", *LOCAL, "-i", str(dst),
             "-map", "0:a", "-f", "null", "-"])
    return dict(video=video, audio=sound, source_range_sec=[origin-start, stop-start] if clip else None)


def prepare(kind, args):
    path = args.source.resolve(strict=True)
    if not path.is_file():
        raise ValueError("expected local file")
    source = identity(path)
    if args.original:
        return dict(source=source, input=source, decision="original", verified=False, reason="requested")
    root = args.output_dir.resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    settings = dict(version=2, kind=kind, clip=args.clip, native=args.native)
    key = hashlib.sha256(json.dumps([source, settings], sort_keys=True).encode()).hexdigest()
    folder = root / key
    name = "input.mp4" if kind == "video" else "input.m4a"
    dest = folder / name
    record = folder / "manifest.json"
    if folder.is_symlink() or dest.is_symlink() or record.is_symlink():
        raise ValueError("refusing symbolic link in input cache")
    if folder.exists():
        data = json.loads(record.read_text(encoding="utf-8"))
        if (data["source"] != source or data["settings"] != settings or not data["verified"]
                or not dest.is_file() or data["input"] != identity(dest)):
            raise ValueError("input cache mismatch; use a new task directory")
        return dict(data, reused=True)
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp) / "validated"
        stage.mkdir(mode=0o700)
        candidate = stage / name
        meta = convert(kind, path, candidate, args)
        if source != identity(path):
            raise ValueError("source changed during conversion")
        inp = identity(candidate)
        if (not args.clip and inp["bytes"] >= source["bytes"] and not args.native
                and path.suffix.lower() in ((".mp4", ".mov") if kind == "video"
                                            else (".aac", ".m4a", ".mp3", ".wav", ".flac", ".ogg"))):
            return dict(source=source, input=source, decision="original", verified=False, reason="no_size_gain")
        inp["path"] = str(dest)
        data = dict(source=source, input=inp, settings=settings, verified=True, decision="prepared",
                    reused=False, **meta)
        (stage / record.name).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        # Only the exclusive directory owner can publish. The manifest is the commit marker.
        folder.mkdir(mode=0o700)
        candidate.replace(dest)
        (stage / record.name).replace(record)
        return data


def main(kind):
    p = argparse.ArgumentParser(description=f"Prepare local {kind} for observation")
    p.add_argument("--output-dir", required=True, type=Path)
    p.add_argument("--clip", nargs=2, type=float, metavar=("START", "END"))
    p.add_argument("--original", action="store_true", help="return original path without conversion")
    p.set_defaults(native=False)
    if kind == "video":
        p.add_argument("--native", action="store_true", help="keep source resolution, high quality re-encode")
    p.add_argument("source", type=Path)
    args = p.parse_args()
    if args.original and (args.clip or args.native):
        p.error("--original requires an unmodified, complete source")
    try:
        print(json.dumps(prepare(kind, args), ensure_ascii=False, allow_nan=False))
    except (OSError, ValueError, KeyError, IndexError, TypeError) as exc:
        print(json.dumps(dict(decision="rejected", reason=str(exc), verified=False)))
        raise SystemExit(1)
