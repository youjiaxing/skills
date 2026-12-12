# 来源与适用边界

外部来源固定至下表基线；私有项目的选择、实测样本和验证文件留在所属项目，不进本公开 Skill。

## 引入方法前的核查

核查候选外部方法时先读正文、关键参考和实际源码/默认参数，目录简介与 Star 只作发现线索。推荐时注明已读范围与是否实跑成片；区分「外部候选、项目实测、用户审美」，仅在目标项目授权验证后才设为默认。

## 上游来源与采纳边界

- **HyperFrames**（固定基线 [9f85cf0](https://github.com/heygen-com/hyperframes/tree/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills)，本地另按 CLI 0.9.53 核查；[Apache-2.0](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/LICENSE) · [CREDITS](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/CREDITS.md)）：
  - 已读 `hyperframes`、`hyperframes-cli`、`hyperframes-registry`、`media-use` 正文与关键参考，及 [reverse-any-video](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills/reverse-any-video/SKILL.md)、[remotion-to-hyperframes](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills/remotion-to-hyperframes/SKILL.md)、[style-sampling](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/skills/style-sampling/SKILL.md)。
  - 源码核查（未挂载实测）：[camera-shake](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/registry/components/camera-shake/camera-shake.html)、[beat-freeze-cut](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/registry/blocks/beat-freeze-cut/beat-freeze-cut.html)、[caption-editorial-emphasis](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/registry/components/caption-editorial-emphasis/caption-editorial-emphasis.html)；旧技能退役见 [skillsManifest.ts](https://github.com/heygen-com/hyperframes/blob/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92/packages/cli/src/utils/skillsManifest.ts#L147)。
  - 借鉴（写入[HyperFrames工作方法](hyperframes-workflow.md)）：确定性时间轴、用途检索按项接入、切点与小屏审片、局部返修与可追溯资产。不引入账号/Pro 模板、遥测上报、批量安装及英文逐词字幕配方。
- **short-drama-storyboard**（[37232f6](https://github.com/zenstory-ai/drama-skills/tree/37232f6d22e174c36e321d2e3a1a3ae871e7d602)，[MIT](https://github.com/zenstory-ai/drama-skills/blob/37232f6d22e174c36e321d2e3a1a3ae871e7d602/LICENSE)）：已读[主文件](https://github.com/zenstory-ai/drama-skills/blob/37232f6d22e174c36e321d2e3a1a3ae871e7d602/skills/short-drama-storyboard/SKILL.md)及 `shot-craft`/`blocking-playbooks`/`keyframe-craft`/`stage-contract`。借鉴镜头目的、听者接招、视线轴、持物连戏与镜号维护（写入[分镜与连戏](shot-continuity.md)）；不引入竖屏默认、模型时长下限与整套工作流。
- **animation-principles**（[8359713](https://github.com/dylantarre/animation-principles/tree/83597134ba8ff59838270f94d7ac7282ffa3b54d)，[MIT](https://github.com/dylantarre/animation-principles/blob/83597134ba8ff59838270f94d7ac7282ffa3b54d/LICENSE)）：已读 `filmmaker`、[anticipation-payoff](https://github.com/dylantarre/animation-principles/blob/83597134ba8ff59838270f94d7ac7282ffa3b54d/skills/02-by-thinking-style/anticipation-payoff/SKILL.md)、`rhythm-pacing`、`staging-mastery`。借鉴准备-顶点-结果与主次错时（写入[喜剧表演](comedy-performance.md)）；不照搬固定比例或反硬切规则。
- **视频生成与提示词参考（2026-11-24）**（整理入[视频生成提示词规范](video-generation-prompting.md)）：
  - **video-prompting-skill**（[79ecf65](https://github.com/Square-Zero-Labs/video-prompting-skill/tree/79ecf65e696733670850cc3fe15e0c844e47bdeb)，`Apache-2.0`）：读 [SKILL.md](https://github.com/Square-Zero-Labs/video-prompting-skill/blob/79ecf65e696733670850cc3fe15e0c844e47bdeb/video-prompting/SKILL.md)；借鉴 I2V 只写变化量、最短自然时长与参数分离。
  - **openmontage**（[2e003e6](https://github.com/openmontageinc/openmontage/tree/2e003e65fa99a0f329478a2c1cdcf26bc481933a)，`AGPL-3.0`）：只读核查 [grok-media](https://github.com/openmontageinc/openmontage/blob/2e003e65fa99a0f329478a2c1cdcf26bc481933a/.agents/skills/grok-media/SKILL.md) 与 [seedance-2-5/reference/techniques.md](https://github.com/openmontageinc/openmontage/blob/2e003e65fa99a0f329478a2c1cdcf26bc481933a/.agents/skills/seedance-2-5/reference/techniques.md)；仅自有文字吸收显式静止锁与短拍分工，不复制代码或提示词原文。
  - **inference-sh/skills**（[13ccb5e](https://github.com/inference-sh/skills/tree/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5)，未见根许可证）：读 [image-to-video](https://github.com/inference-sh/skills/blob/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5/tools/video/image-to-video/SKILL.md) 与 [video-prompting-guide](https://github.com/inference-sh/skills/blob/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5/guides/prompting/video-prompting-guide/SKILL.md)；仅参考动作克制与单主运动原则，不引入 CLI。

## 复用与 2026-12-09 上游增量核查

本 Skill 以自有文字总结方法，不复制上游源码；后续若改编实质文档、代码或素材须保留对应版权、许可证与必要 `NOTICE` 并标记修改。以下为 6 源静态增量核查（未升级本机 CLI 0.9.53）：

| 来源 | 基线 → 目标 | 核查结论 |
| --- | --- | --- |
| `heygen-com/hyperframes` | [`9f85cf0` → `9beead7`](https://github.com/heygen-com/hyperframes/compare/9f85cf0a252b25dcf70b08c3c0bbbaebb4cbff92...9beead7f56b447f1f12812cc89e50d39a8367e3a) | 吸收 [`ea2acd0`](https://github.com/heygen-com/hyperframes/commit/ea2acd0)（嵌套图层用 `autoAlpha` 替代 `visibility`）；[`b217470`](https://github.com/heygen-com/hyperframes/commit/b217470)（`doctor`）与 [`d08fe46`](https://github.com/heygen-com/hyperframes/commit/d08fe46)（统一着色 clip）暂留待核；不引入遥测（`7f54fde`）与云流程。 |
| `zenstory-ai/drama-skills` | [`37232f6` → `028d869`](https://github.com/zenstory-ai/drama-skills/compare/37232f6d22e174c36e321d2e3a1a3ae871e7d602...028d8698c5ce18d66dba4d6e975fa82fb294869e) | 吸收 [`4e8be04`](https://github.com/zenstory-ai/drama-skills/commit/4e8be04)（换机位大朝向首帧明写陈设左右顺序与画外排除，小样本实测有效但仍需核查多余家具）。 |
| `dylantarre/animation-principles` | [`8359713`](https://github.com/dylantarre/animation-principles/commit/83597134ba8ff59838270f94d7ac7282ffa3b54d) | 无增量。 |
| `Square-Zero-Labs/video-prompting-skill` | [`79ecf65`](https://github.com/Square-Zero-Labs/video-prompting-skill/commit/79ecf65e696733670850cc3fe15e0c844e47bdeb) | 无增量。 |
| `openmontageinc/openmontage` | [`2e003e6` → `4b5c6d9`](https://github.com/openmontageinc/openmontage/compare/2e003e65fa99a0f329478a2c1cdcf26bc481933a...4b5c6d96a37d0e271737e51ba7e1ec4627eb5957) | 已引用参考无变更。 |
| `inference-sh/skills` | [`13ccb5e` → `7d428d0`](https://github.com/inference-sh/skills/compare/13ccb5ea05deaa3ff9c8ba5c78d1e37756cc14b5...7d428d0d24983303e0e5e8be5101278511701aee) | 已引用参考无变更。 |
