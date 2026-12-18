"""Real codec tests for the failures that file size and basic metadata miss."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from PIL import Image

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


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
