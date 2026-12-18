# 视频与动图输入

从技能目录运行，依赖 Python 3.9+、FFmpeg（支持 libx264、AAC 和 fps_mode）与 ffprobe。只接受本地普通文件；不接受播放列表、远程 URL 或拼接脚本。只把调用方已获授权的素材交给观察者。

```bash
python3 scripts/prepare-video.py --output-dir "$TASK_OUTPUT/model-input" -- "$VIDEO_PATH"
python3 scripts/prepare-video.py --output-dir "$TASK_OUTPUT/model-input" --native --clip 12.5 17.8 -- "$VIDEO_PATH"
```

- 默认全片 H.264 代理，按画面显示方向自适应缩放：横屏或方图按比例收进 1280×720，竖屏（含旋转元数据为竖屏的录屏/拍摄）按比例收进 720×1280，保持帧时间线。完整 AAC 音轨优先复制，其他音轨和带声切片转 AAC。字幕流、章节、附件不随代理交付，涉及这些内容时另附原件。需要检查颜色、透明度、压缩伪影、循环边界或像素证据时使用 `--original`。
- `--clip START END` 为相对源开头的秒数，包含与区间相交的完整帧，按清单 `source_range_sec` 回映实际源区间。按问题和视觉事件取片，包含变化前后。细字和细微动作加 `--native` 保留原分辨率，仍是有损重编码。局部切片不能替代要求观看的全片。
- GIF、APNG 走视频入口检查一轮帧顺序与停留时间；解码器不支持、帧时长不匹配、透明度影响内容等情况保留原始动图。不能用第一帧代表整段。其他多帧格式按原件能力核验。
- 清单 `source` 与 `input` 含路径、字节、SHA-256。准备成功的 `decision=prepared` 按模式核验时间线：短片（≤ 60 秒）、GIF/APNG 及 `--clip` 切片校验全部选定帧时间戳与时长（容差 1 毫秒，`video.validation="full"`）；超过 60 秒的常规全片执行全流解码、总时长核对与首/中/尾抽样窗口逐帧校验（`video.validation="sampled"`）。
- 音轨均校验数量、声道、采样率、起止位置及解码，尾部容许一包 AAC 填充。`--original` 或常见视频压缩无收益时 `decision=original`、`verified=false`，不代表已解码。拒绝时退出非零，`decision=rejected` 无可用输入；核验失败回到原件或报告受阻，不能仅因文件存在声明完成。
- 仅同一私人任务目录内按来源、哈希及参数复用，复用前重新核对副本哈希。`reused=true` 表示本次没有再次转码。未完成或被替换的副本不复用、不覆盖，另选新任务目录。
