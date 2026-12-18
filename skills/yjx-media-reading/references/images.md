# 静态图片、超长图与多图拼版

从本技能目录运行；`TASK_OUTPUT` 是调用方建在观察者可读路径下的私人任务目录，`IMAGE_PATH` 是已经取得的图片路径：

```bash
python3 scripts/prepare-images.py --output-dir "$TASK_OUTPUT/model-input" -- "$IMAGE_PATH"
python3 scripts/prepare-images.py --output-dir "$TASK_OUTPUT/model-input" --sheet contact -- "$IMG1" "$IMG2" ...
python3 scripts/prepare-images.py --output-dir "$TASK_OUTPUT/model-input" --sheet compare --labels "改前" "改后" -- "$BEFORE" "$AFTER"
```

支持一次传入多张图片。依赖 Python 3.9+、Pillow（`requirements.txt`）和 PATH 中的 `cwebp`（libwebp 工具；可用 `--cwebp` 指定位置）。脚本不联网或调用模型。缺少 Pillow 时返回未经本地解码核验的原图并标明原因；缺少编码器时返回已核验的原图或无损分片，不静默声称压缩成功。

## 单图压缩、EXIF 转正与超长图分片

日常统一采用 WebP `-q 95 -m 4 -sharp_yuv`，保持原分辨率，复制可保留的元数据，只有输出可解码、尺寸和 ICC 匹配且字节更小时才采用。它是高质量有损编码，不承诺像素一致。当前仅转换不透明、8-bit、静态 PNG/JPEG；透明、高位深、动图、其他格式，以及色彩元数据不能安全保持的输入沿用原图。任务明确要求原始字节、像素或原始方向时使用 `--original`。

- **EXIF 旋转自动转正**：非 `--original` 模式下，可安全处理的 8-bit 静态 PNG/JPEG 若带旋转方向标签（`orientation != 1`），脚本先在内存副本中转正像素并清除方向标签，再走 WebP 压缩、长图分片或拼图。`source` 严格保留原图路径与 SHA-256，绝不改写原文件；转正副本在 `input` 中标明正立尺寸与 `transposed: true`。
- **超长图分片**：视觉正立单帧高 `> 3000px` 且高宽比 `> 2.5` 时，脚本保留原图 `input` 路径并输出有序 `tiles`，跳过无意义的整图 WebP 编码。来源可压缩且 `cwebp` 可用时，每个分片分别尝试 `-q 95 -m 4 -sharp_yuv` 压缩（更小且校验通过才采纳 WebP，否则保持 PNG）；优先按空白带切分，无分隔带时用重叠窗口。可用参数见脚本 `--help`；按清单的 `index`、`path` 和 `y_start` / `y_end` 选择有序分片。

## 多图接触表与对比拼版（`--sheet`）

按任务意图显式启用 `--sheet`，仅校验源身份并生成拼图，不预压全部单图；现有单图/多图调用不受影响：

- **`--sheet contact`（批量粗筛定位）**：适用于大量附图、步骤截图或候选图的**第一阶段筛选**。默认每页最多 9 张（3×3，可用 `--max-per-sheet` 调整），超过自动分页，每格内容长边上限 `480px`（`--cell-size`），顶部绘制 `[01] 文件名` 标签与分隔边框。观察者先看接触表定位命中格号，再只对命中的源文件运行常规 `prepare-images.py` 读原分辨率副本。
- **`--sheet compare`（2–4 张局部对照）**：适用于改版前后 UI、连续步骤或关键相位的并排视觉比较。限制 2–4 张，按 2 列排版，默认每格长边上限 `960px`，支持 `--labels` 自定义简短标签。
- **拼图禁区与过滤**：禁止用接触表替代最终文字转录、表格读取、像素/色准/透明度检验、单图最终尺寸验收或全幅 0–1 坐标定位（如手机点击定位）。多帧动图与超长图会自动跳过（`decision: "skipped"`，原因 `animated_or_multiframe` / `ultra_long_image`），提醒分别改走视频入口或常规分片；透明图合到中性灰底并在清单标 `alpha_flattened: true`。`--sheet` 不能与 `--original` 联用。

## 清单与阅读要求

stdout 输出路径与元数据清单。常规模式记录每项 `source`、`input` 与 `tiles` 的路径、SHA-256、字节、格式和尺寸，`decision` 为 `compressed`、`transposed`、`original` 或 `rejected`；`--sheet` 模式额外输出 `sheets`（每页拼图的路径、网格及 `cells` 到 `source_path`/`source_sha256` 的映射）。

原图及已有输出不被覆盖；源在准备期间改变则拒绝。`rejected` 没有可用输入，不可继续识读；`verified: false` 只能称未本地核验，不能凭路径声称图片有效或已经看过。

完成条件：每个待识读来源都有选定的 `input.path`、`tiles` 或明确命中的拼图索引，或明确失败，原图与副本身份可追溯；禁止凭接触表或缩略图下最终文字结论、遗漏必要画面或把完整核验改成抽样。长图与密集文字用原分辨率并行读取有序分片，宿主支持时给 `view_image` 传 `detail: "original"`，否则核对等价能力。不能辨认时注明缺失区域；多帧输入涉及变化与停留时间转[视频与动图](video.md)。
