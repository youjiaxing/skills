"""Real codec tests for the failures that file size and basic metadata miss."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import media_input


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "needs FFmpeg")
class MediaInputs(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = self.root / "speech and video.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25",
                        "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "2",
                        "-c:v", "libx264", "-c:a", "aac", str(self.src)], check=True)

    def prepare(self, *args, kind="video", ok=True):
        p = subprocess.run([sys.executable, "-B", str(SCRIPTS / f"prepare-{kind}.py"),
                            "--output-dir", str(self.root / "out"), *args, "--", str(self.src)],
                           capture_output=True, text=True)
        self.assertEqual(p.returncode == 0, ok, p.stdout + p.stderr)
        return json.loads(p.stdout)

    def test_native_clip_covers_partial_edges_and_retains_audio(self):
        result = self.prepare("--native", "--clip", "0.43", "1.19")
        self.assertEqual(result["source_range_sec"], [.4, 1.2])
        self.assertEqual(result["video"]["frames"], 20)
        self.assertAlmostEqual(result["audio"][0]["end_sec"], .8, places=2)
        self.assertFalse(self.prepare("--clip", "0", "4", ok=False)["verified"])

    def test_reuse_detects_replaced_copy_and_symlink(self):
        args = ["--clip", "0", "1"]
        dst = Path(self.prepare(*args)["input"]["path"])
        self.assertTrue(self.prepare(*args)["reused"])
        original = self.src.read_bytes()
        dst.write_bytes(b"x" * dst.stat().st_size)
        self.prepare(*args, ok=False)
        dst.unlink()
        dst.symlink_to(self.src)
        self.prepare(*args, ok=False)
        self.assertEqual(self.src.read_bytes(), original)

    def test_gif_preserves_unequal_delays_including_final_frame(self):
        self.src = self.root / "animated.gif"
        frames = [Image.new("RGB", (120, 80), c) for c in ("red", "yellow", "green")]
        frames[0].save(self.src, save_all=True, append_images=frames[1:], duration=[120, 270, 410])
        result = self.prepare()
        probe = subprocess.check_output(["ffprobe", "-v", "error", "-of", "json",
                                         "-show_entries", "frame=pts_time", result["input"]["path"]])
        self.assertEqual([float(i["pts_time"]) for i in json.loads(probe)["frames"]], [0, .12, .39])
        self.assertAlmostEqual(result["video"]["end_sec"], .8)

    def test_audio_segment_is_distinct_from_full_source(self):
        seg = self.prepare("--clip", "0.5", "1.5", kind="audio")
        self.assertIsNone(seg["video"])
        self.assertAlmostEqual(seg["audio"][0]["end_sec"], 1, places=2)
        self.assertEqual(self.prepare("--original", kind="audio")["input"], seg["source"])

    def test_reject_indirect_input(self):
        self.src = self.root / "list.ffconcat"
        self.src.write_text("ffconcat version 1.0\nfile 'speech and video.mp4'\n")
        self.assertNotIn("input", self.prepare(ok=False))

    def test_portrait_video_scales_within_720x1280(self):
        # Raw 1080x1920 portrait video should scale to 720x1280, not 404x720.
        portrait = self.root / "portrait.mp4"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=5",
             "-t", "1", "-c:v", "libx264", "-crf", "10", str(portrait)],
            check=True,
        )
        self.src = portrait
        result = self.prepare()
        self.assertEqual(result["decision"], "prepared")
        self.assertEqual((result["video"]["width"], result["video"]["height"]), (720, 1280))
        self.assertEqual(result["video"]["validation"], "full")

        # Landscape storage with 90-degree rotation metadata is visually portrait and scales to 720x1280.
        raw_land = self.root / "raw_landscape.mp4"
        rotated = self.root / "rotated_portrait.mp4"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=5",
             "-t", "1", "-c:v", "libx264", "-crf", "10", str(raw_land)],
            check=True,
        )
        subprocess.run(
            ["ffmpeg", "-v", "error", "-display_rotation", "90", "-i", str(raw_land),
             "-c", "copy", str(rotated)],
            check=True,
        )
        self.src = rotated
        rot_result = self.prepare()
        self.assertEqual(rot_result["decision"], "prepared")
        self.assertEqual((rot_result["video"]["width"], rot_result["video"]["height"]), (720, 1280))

    def test_long_video_uses_sampled_validation(self):
        long_vid = self.root / "long.mp4"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=5",
             "-t", "62", "-c:v", "libx264", "-crf", "10", str(long_vid)],
            check=True,
        )
        self.src = long_vid
        result = self.prepare()
        self.assertEqual(result["decision"], "prepared")
        self.assertEqual(result["video"]["validation"], "sampled")
        self.assertEqual(len(result["video"]["sampled_windows_sec"]), 3)
        self.assertAlmostEqual(result["video"]["end_sec"], 62.0, delta=0.2)

    def test_run_allows_nonfatal_stderr_when_returncode_zero(self):
        ok_proc = subprocess.CompletedProcess(["ffprobe"], 0, stdout=b"ok", stderr=b"nonfatal notice")
        with patch.object(media_input.subprocess, "run", return_value=ok_proc):
            self.assertEqual(media_input.run(["ffprobe"]), b"ok")
        fail_proc = subprocess.CompletedProcess(["ffprobe"], 1, stdout=b"", stderr=b"fatal")
        with patch.object(media_input.subprocess, "run", return_value=fail_proc):
            with self.assertRaises(ValueError):
                media_input.run(["ffprobe"])
