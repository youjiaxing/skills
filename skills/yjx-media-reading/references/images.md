# 静态图片与超长图

从本技能目录运行；`TASK_OUTPUT` 是调用方的私人任务输出目录，`IMAGE_PATH` 是已经取得的图片路径：

```bash
python3 scripts/prepare-images.py --output-dir "$TASK_OUTPUT/model-input" -- "$IMAGE_PATH"
```

支持一次传入多张图片。依赖 Python 3.9+、Pillow（`requirements.txt`）和 PATH 中的 `cwebp`（libwebp 工具；可用 `--cwebp` 指定位置）。脚本不联网或调用模型。缺少 Pillow 时返回未经本地解码核验的原图并标明原因；缺少编码器时返回已核验的原图，不静默声称压缩成功。

日常统一采用 WebP `-q 95 -m 4 -sharp_yuv`，保持原分辨率，复制可保留的元数据，只有输出可解码、尺寸和 ICC 匹配且字节更小时才采用。它是高质量有损编码，不承诺像素一致。当前仅转换不透明、8-bit、静态 PNG/JPEG；透明、高位深、动图、其他格式，以及方向或色彩元数据不能安全保持的输入沿用原图。任务明确要求原始字节或像素研究时使用 `--original`。

**超长图分片**：正立单帧高 `> 3000px` 且高宽比 `> 2.5` 时，脚本保留整图 `input` 并输出 `tiles`。分片不依赖是否压缩为 WebP；优先按空白带切分，无分隔带时用重叠窗口，原文件不覆盖。可用参数见脚本 `--help`；按清单的 `index`、`path` 和 `y_start` / `y_end` 选择有序分片。

stdout 是路径与元数据清单：每项 `source`、`input` 与 `tiles` 分别记录路径、SHA-256、字节、格式和尺寸，`decision` 为 `compressed`、`original` 或 `rejected`，`reason` 说明选择原因，`verified` 表示是否做过本地解码与分片覆盖核验。原图及已有输出不被覆盖；源在准备期间改变则拒绝该项。`rejected` 没有可用 `input`，不可继续识读；`verified:false` 只能称未本地核验，不能凭路径声称图片有效或已经看过。

完成条件：每个待识读来源都有选定的 `input.path`（及超长图的 `tiles` 清单）或明确失败，原图与副本身份可追溯；不因节省传输而缩小分辨率、遗漏必要画面或把完整核验改成抽样。

长图与密集文字用原分辨率并行读取有序分片。宿主支持时给 `view_image` 传 `detail: "original"`，否则核对等价能力。不能辨认时注明缺失区域，不能凭缩略图推断全文。多帧输入的图片清单只证明文件检查结果，涉及变化与停留时间转[视频与动图](video.md)。
