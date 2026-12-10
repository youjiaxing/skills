# 来源与适用边界

外部方法的记录截至2026-11-16。这里固定来源与采用边界；项目自己的选择、实测片段和验证文件保存在所属私有项目，不复制到公开 Skill。

## 引入方法前的核查

先读 Skill 正文、决定性参考、实际样例；涉及工具行为再下探相关源码、默认参数与副作用。目录简介、安装量和 Star 只帮助发现候选，不能代替这些证据。推荐时说明已读范围，以及是否真正运行或看过成片。

区分三种来源：外部候选方法、项目已有实测经验、用户审美选择。它们不是统一的成熟度排名；一项技术实测也不能自动证明用户喜欢其效果。候选只有经过适用项目的授权验证后，才可成为该项目默认；验证结果和覆盖限制一起记录。

## HyperFrames

- 固定提交：[9f85cf0](https://github.com/heygen-com/hyperframes/tree/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills)。本地工具实现另按 CLI 0.9.53 核查，不能将 GitHub main 的文件自动当作本机行为。
- 已读 `hyperframes`、`hyperframes-cli`、`hyperframes-registry`、`media-use` 正文，以及分镜、角色表演、motion、captions、review、format、runtimes、CLI检查、资产复用和组件挂载/质量参考。
- 注册表补充已读 `search.md`、`wiring-blocks.md`、`wiring-components.md`、`install-locations.md`、`component-quality-bar.md`，并对照本地0.9.53的catalog与add实现。采用用途检索、按项选择、检查真实挂载与组件版本；不继承搜索未命中自动外发反馈、批量安装或默认下载语义搜索模型。
- 决定性源码：本地 snapshot 的场景推导、media-use 的 candidates/cache/manifest/media-home；固定提交下注册表的 [camera-shake](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/registry/components/camera-shake/camera-shake.html)、[beat-freeze-cut](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/registry/blocks/beat-freeze-cut/beat-freeze-cut.html)、[caption-editorial-emphasis](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/registry/components/caption-editorial-emphasis/caption-editorial-emphasis.html)。三者仅源码核查，未挂载实测。
- 借鉴：明确镜头与阅读窗口、确定性时间轴、组件边界、切点/小屏审片、局部返修、可追溯资产。具体使用边界见 [HyperFrames工作方法](hyperframes-workflow.md)。
- 不直接采用：固定宣传片节奏、英文逐词字幕配方、表情永不硬切、轮廓抖动；账号/Pro模板、生成服务、遥测及不主动披露费用的供应商规则不由本 Skill 继承。
- 旧技能退役依据：[skillsManifest.ts](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/packages/cli/src/utils/skillsManifest.ts#L147)。旧 animation/creative/keyframes/studio 和多个工作流整合进综合参考；audio 指向 media-use mixing。安装目录可能仍保留历史名称，不能据此要求逐个补装。
- [根许可证 Apache-2.0](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/LICENSE)；[CREDITS](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/CREDITS.md)另列依赖、字体和素材来源。具体素材、第三方代码及服务模板分别核查，不将根许可扩大到整个生态。

### 其他官方方法的借鉴

- [reverse-any-video](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills/reverse-any-video/SKILL.md)：已读正文及start、people、animated、match参考。借鉴连续原帧定位切点、短促特效与硬切；其人物/绘制动画流程包含重拍或生成视频，代码有限动画项目不继承该步骤，也不将复刻相似度当表演质量。
- [remotion-to-hyperframes](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills/remotion-to-hyperframes/SKILL.md)：已读正文、api-map、escape-hatch、eval、timing、limitations、sequencing、transitions及lint_source.py。借鉴迁移后可编辑范围和近似项记录；正则扫描不是运行正确性证明，弹性与定格映射须保留原状态，不把映射表当无损转换器。只有真实外部工程迁移任务才考虑完整接入。
- [style-sampling](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills/style-sampling/SKILL.md)：已读正文及remix参考；实际是五类Pro系列模板入口，未拉取或审查受服务控制的模板内部。只参考前期规划与草稿验收顺序，不继承其模板声音/画面规则、服务流程及文件覆盖要求。

上述方法按候选写入[HyperFrames工作方法](hyperframes-workflow.md)，未新增工程迁移、复刻渲染或成片验证；本来源记录不触发安装。

## short-drama-storyboard

- 固定提交：[37232f6](https://github.com/zenstory-ai/drama-skills/tree/37232f6d22e174c36e321d2e3a1a3ae871e7d602)。已读[主文件](https://github.com/zenstory-ai/drama-skills/blob/37232f6d22e174c36e321d2e3a1a3ae871e7d602/skills/short-drama-storyboard/SKILL.md)、同目录 `references/shot-craft.md`、`blocking-playbooks.md`、`keyframe-craft.md`、`stage-contract.md`，并核对公开分镜样例与评估说明。
- 借鉴：镜头目的、起点与终点、听者接招、视线轴、持物连戏、镜号修订关系，写入[分镜与连戏](shot-continuity.md)。与已有经验重合的方法合并维护，不因多一个来源重复加规则。
- 不引入：竖屏默认构图、视频模型时长下限、全套跨文档格式及生成工作流。评估说明中剧本质量与流程回归不证明分镜成片质量；未做同条件制作成本试验。
- [MIT许可证](https://github.com/zenstory-ai/drama-skills/blob/37232f6d22e174c36e321d2e3a1a3ae871e7d602/LICENSE)。

## animation-principles

- 固定提交：[8359713](https://github.com/dylantarre/animation-principles/tree/83597134ba8ff59838270f94d7ac7282ffa3b54d)。已读 `filmmaker`、[anticipation-payoff](https://github.com/dylantarre/animation-principles/blob/83597134ba8ff59838270f94d7ac7282ffa3b54d/skills/02-by-thinking-style/anticipation-payoff/SKILL.md)、`rhythm-pacing`、`staging-mastery` 及相关 timing/GSAP 方法。
- 借鉴：准备姿势、动作顶点、结果姿势，节拍与静止保持，主次动作错时。按候选方法写入[喜剧表演](comedy-performance.md)，未作为项目成片效果或省工保证。
- 不采用：每个动作都反向准备的绝对化要求、统一时长比例、套用UI循环动效、为流畅而排除硬切。原文未提供项目所需的完整配音/绘稿/渲染实现。
- [MIT许可证](https://github.com/dylantarre/animation-principles/blob/83597134ba8ff59838270f94d7ac7282ffa3b54d/LICENSE)。

## 视频生成与提示词外部参考（2026-11-24 增补）

- **video-prompting-skill**（固定提交：[79ecf65](https://github.com/Square-Zero-Labs/video-prompting-skill/tree/79ecf65e696733670850cc3fe15e0c844e47bdeb)，`Apache-2.0`）：已读 [SKILL.md](https://github.com/Square-Zero-Labs/video-prompting-skill/blob/79ecf65e696733670850cc3fe15e0c844e47bdeb/video-prompting/SKILL.md) 及仓库文件结构。借鉴 I2V 只描写变化量而不重述静态画风、按动作选最短自然时长、提示词与外部控制参数分离，整理入[视频生成与图生视频提示词规范](video-generation-prompting.md)；不整包引入或依赖其细分模型（`ltx2`、`ovi` 等）全套模版。
- **openmontage**（固定提交：[2e003e6](https://github.com/openmontageinc/openmontage/tree/2e003e65fa99a0f329478a2c1cdcf26bc481933a)，根仓库 `AGPL-3.0`）：只读核查 [grok-media](https://github.com/openmontageinc/openmontage/blob/2e003e65fa99a0f329478a2c1cdcf26bc481933a/.agents/skills/grok-media/SKILL.md)、[seedance-2-5/reference/techniques.md](https://github.com/openmontageinc/openmontage/blob/2e003e65fa99a0f329478a2c1cdcf26bc481933a/.agents/skills/seedance-2-5/reference/techniques.md) 与目录边界。**仅以自有文字吸收** `STILLNESS LOCK` 显式静止约束与 Grok 短拍/多参考分工经验；不复制上游代码或提示词原文，不引入其官方直连 API/价格假设、自有 TTS 工具及冲突的 `hyperframes` 技能目录。
- **inference-sh/skills**（固定提交：[13ccb5e](https://github.com/inference-sh/skills/tree/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5)，未见根许可证）：只读核查 [image-to-video](https://github.com/inference-sh/skills/blob/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5/tools/video/image-to-video/SKILL.md) 与 [video-prompting-guide](https://github.com/inference-sh/skills/blob/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5/guides/prompting/video-prompting-guide/SKILL.md) 正文。只参考 *Subtle > Dramatic* 动作克制与单主镜头运动描述原则；不安装其 `belt` CLI 封装，不抄录原文件。

以上三条仅为经核查的外部候选方法提炼，未作为项目成片质量或跨通道契约保证。

## 复用与维护

本文与相邻参考为针对本流程重述的方法总结，没有复制整个上游 Skill 或组件源码。以后复制/改编实质文档、代码或素材时，在副本保留对应版权、许可证和必要 NOTICE，并标记修改；字体、第三方依赖与服务内容按各自条款处理。

更换上游版本时只重查影响当前方法的部分，先验证再更新来源记录。实际发生的错误和用户反馈写回负责该行为的一处文档或组件，链接其他使用处；保留未验证事项，不以增加文档数量作为完成标准。

## 2026-12-09 上游增量核查

核对上述 6 个外部来源默认分支（均为 `main`）与固定基线的增量，重点核查已引用技能及相邻参考路径（静态对照，未升级本机 HyperFrames CLI 0.9.53 或运行渲染实测）：

| 来源 | 固定基线 → 本次目标 | 核查范围与结果 |
| --- | --- | --- |
| `heygen-com/hyperframes` | [`9f85cf0` → `9beead7`](https://github.com/heygen-com/hyperframes/compare/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92...9beead7f56b447f1f12812cc89e50d39a8367e3a) | 扫描 `skills/` 顶层结构（新增 `figma`、`slideshow`，原引用入口均保留）与 `skills/hyperframes/SKILL.md`、`media-use/references/media-treatments.md` 增量提交，未审计全仓引擎代码与全部注册表组件。 |
| `zenstory-ai/drama-skills` | [`37232f6` → `028d869`](https://github.com/zenstory-ai/drama-skills/compare/37232f6d22e174c36e321d2e3a1a3ae871e7d602...028d8698c5ce18d66dba4d6e975fa82fb294869e) | 精查 `skills/short-drama-storyboard/` 增量提交（4e8be04、74d8ccd、5f90e37、19ea837 等）；其余改动主要为脚本正则收紧、可移植性重构、文案润色及新增外部视频模型方言。 |
| `dylantarre/animation-principles` | [`8359713`](https://github.com/dylantarre/animation-principles/commit/83597134ba8ff59838270f94d7ac7282ffa3b54d)，无增量 | 默认分支头与固定提交相同。 |
| `Square-Zero-Labs/video-prompting-skill` | [`79ecf65`](https://github.com/Square-Zero-Labs/video-prompting-skill/commit/79ecf65e696733670850cc3fe15e0c844e47bdeb)，无增量 | 默认分支头与固定提交相同。 |
| `openmontageinc/openmontage` | [`2e003e6` → `4b5c6d9`](https://github.com/openmontageinc/openmontage/compare/2e003e65fa99a0f329478a2c1cdcf26bc481933a...4b5c6d96a37d0e271737e51ba7e1ec4627eb5957) | 2 提交，仅修改 Python 工具脚本与测试；原参考 `grok-media`、`seedance-2-5/reference/techniques.md` 无变更。 |
| `inference-sh/skills` | [`13ccb5e` → `7d428d0`](https://github.com/inference-sh/skills/compare/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5...7d428d0d24983303e0e5e8be5101278511701aee) | 1 提交，仅修改 `sdk/building-apps/SKILL.md`；原参考 `image-to-video` 与 `video-prompting-guide` 无变更。 |

吸收结果与边界：

- **已吸收 C1：HyperFrames 嵌套图层显隐统一用 `autoAlpha` 而非 `visibility`。** 上游 [`ea2acd0`](https://github.com/heygen-com/hyperframes/commit/ea2acd0) 指出在嵌套图层上使用 `visibility` 补间会导致倒回跳帧后内层残留可见。同日经用户批准，已补入 [hyperframes-workflow.md](hyperframes-workflow.md)“可独立跳帧的动画”；规则基于 GSAP 行为、不依赖升级本地 CLI 0.9.53。仅静态核对，未运行渲染实测。
- **已吸收 C2：换机位大朝向的首帧显式写出陈设左右顺序与画外排除。** `drama-skills` 在 [`4e8be04`](https://github.com/zenstory-ai/drama-skills/commit/4e8be04) 给出小样本实测（每法 4 张）：按本镜机位写明可见陈设的从左到右顺序与机位身后/画外陈设后，灯位与门位错位显著下降（但管不住模型多画家具，仍需对照场景图复核）。同日经用户批准，已按有边界提示词技巧补入 [shot-continuity.md](shot-continuity.md)。仅静态核对。
- **待核实与保留边界：** HyperFrames [`b217470`](https://github.com/heygen-com/hyperframes/commit/b217470) 建议设计前运行 `hyperframes doctor --json` 预检 FFmpeg/FFprobe，但本地参考固定在 CLI 0.9.53，须先核实本地 CLI 版本是否支持该命令后再决定是否写入。[`d08fe46`](https://github.com/heygen-com/hyperframes/commit/d08fe46) 提出对纯代码绘制帧先渲染时间窗为 clip 再以 `muted <video>` 施加统一颗粒/暗角着色器，当前仅在确需与实拍统一着色时按需参考。HyperFrames 的遥测/使用上报（`7f54fde`）、云渲染与账号流程，以及 `drama-skills` 的脚本门禁体系与新模型全套方言均不引入。
