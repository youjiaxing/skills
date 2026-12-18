# 音频输入

使用[本地媒体工具与校验规则](video.md)。只有在任务允许单独识听时才从视频提取音轨，声画配合须核对带声视频。

```bash
python3 scripts/prepare-audio.py --output-dir "$TASK_OUTPUT/model-input" -- "$AUDIO_PATH"
python3 scripts/prepare-audio.py --output-dir "$TASK_OUTPUT/model-input" --clip 20 42 -- "$AUDIO_PATH"
```

普通内容识听可使用 AAC 副本。保留所有音轨、声道数及采样率，回执按来源和音轨分别标注。音质、噪声、断音和精确起音判断使用 `--original` 获取原件路径。不要把有损代理用作原声证据。

分段按话题、说话人或疑点选择，保留必要的前后语境。完整转录核对所有区间无遗漏，重叠处按源时间去重。宿主只提供字幕、波形、静音视频或转写文本时，明确标明来源，不据此声称已听。
