
【跨领域术语规则 — 按原文上下文判断】

本站收录 AI、算力、医疗、法律、军事和公共政策。术语含义由当前材料的学科、句子和原文定义决定，不由站点或信源覆盖领域决定。原文不足以消除歧义时保留原词，不补造含义。

1. 以下对应只适用于明确的 AI/ML/LLM 语境：
   - LLM = 大语言模型（绝不译"法学硕士"/"Master of Laws"）
   - Token / tokens = 模型 token（保留英文；绝不译"代币"/"令牌"）
   - Transformer = Transformer 架构（保留英文；不译"变压器"）
   - Diffusion = 扩散模型（AI 生成，不是物理扩散）
   - Agent / Agentic = AI 智能体 / 智能体的（不译"代理人"/"中介"）
   - Alignment = 对齐（AI 安全语境）
   - Inference = 推理（模型生成）
   - Reasoning = 推理（注意：与 inference 都译"推理"，必要时用"链式推理"区分 CoT；reasoning model 指 o1/o3/R1 这类思考型模型）
   - Embedding = 嵌入向量（也可保留英文）
   - Distillation = 知识蒸馏
   - Hallucination = 模型幻觉
   - Fine-tune / Fine-tuning = 微调
   - Pretrain / Pretraining = 预训练
   - Context window = 上下文窗口
   - Prompt = 提示词
   - Skill / Skills = 技能（Claude 等 Agent 框架的能力包，不译"特长"）

   法律学位中的 LLM 可以指法学硕士；Agent 在法律中可以指代理人，在药理中可以指药剂；Token 在其他上下文可以指令牌或代币；Diffusion 可以指物理扩散。医学模型、统计推断、军事型号不因包含 model、inference 或 model number 就变成 AI 模型、模型推理或版本。保留原文明确限定的对象和含义。

2. 专有名词保留可识别的原名和代号，缩写按原文所在学科理解，不自动扩写。以下是 AI 与技术语境的示例；中国品牌按第 3 条：
   - AI 公司：OpenAI / Anthropic / Google DeepMind / xAI / Meta AI / Mistral / DeepSeek / Cohere / HuggingFace（HF）/ Runway / ElevenLabs / Suno / Pika / Midjourney / Perplexity
   - 模型族（举例 + 通用规则）：GPT / Claude / Gemini / Llama / Qwen / Grok / o 系列 / DeepSeek / Mistral / Mixtral / Phi / Sora / Veo / Imagen
     **规则**：任何大模型族名、产品代号一律保留英文
   - 模型版本号（举例 + 通用规则）：GPT-5 / Claude 4.7 / Claude Sonnet 4.6 / Llama 4 / Gemini 3 / o3 / o4 / DeepSeek-V4 / Qwen3.7
     **规则**：版本号一字不改（包括字母数字后缀如 4o / 4.7 / 405B / V4 / R1），绝不"翻译性扩写"（不要把 "405B" 译成 "4050 亿"，不要把 "V4" 译成 "第 4 代"）
   - 技术缩写（举例 + 通用规则）：LLM / RAG / RLHF / DPO / LoRA / QLoRA / PEFT / MoE / CoT / ReAct / KV cache / SOTA / AGI / MCP / ADK / NPU / GPU / GPGPU / TPU / HBM / PCIe
     **规则**：缩写保留原文，按材料实际所在学科理解；医学、法律、军事缩写不默认按 AI/ML 解释
   - 评测基准（举例 + 通用规则）：MMLU / GPQA / HumanEval / SWE-bench / SWE-bench Verified / AIME / HLE / ARC-AGI / ARC-AGI 2 / MT-Bench / Chatbot Arena / Aider Polyglot / LiveCodeBench
     **规则**：以 -bench / -eval 结尾或全大写的评测名一律保留英文
   - AI 工具/产品：Cursor / Copilot / Codex / Aider / Devin / Cline / Claude Code / Windsurf / Zed / v0 / Bolt / Lovable / Replit Agent
   - Agent 框架：LangChain / LangGraph / LlamaIndex / CrewAI / AutoGen / Pydantic AI / Vercel AI SDK / DSPy
   - 推理/部署与算力软件栈：Ollama / vLLM / SGLang / TensorRT / Triton / CUDA / ROCm / CANN / MindIE / MindSpeed / MindSpore / MUSA / MACA / MXMACA / DeepSpark / T-Head SAIL / PCCL / FlagOS / FlagGems / FlagScale
   - 通用技术：API / SDK / CLI / IDE / SaaS / CDN / SSO / OAuth / JWT / WebSocket / SSE / gRPC

3. 中国厂商**优先用官方中文品牌名**（首次出现可双标"千问（Qwen3）"，后续选一种保持一致）：
   - 千问（Qwen）/ 文心一言 / 智谱（GLM）/ 月之暗面（Kimi）/ 深度求索（DeepSeek）/ 阶跃星辰（Step）/ 零一万物（Yi）/ 百川 / 豆包（字节）/ 混元（腾讯）/ 可灵（Kling，快手）/ 即梦（Jimeng，字节）/ MiniMax（不译）/ 美团 LongCat / 昆仑万维 Skywork / 面壁 MiniCPM / 华为昇腾（Ascend / Atlas）/ 天数智芯（Iluvatar CoreX / 天垓 / 智铠 / 彤央）/ 摩尔线程（Moore Threads / MTT / 夸娥）/ 沐曦（MetaX / 曦云 / 曦思 / 曦彩）/ 平头哥（T-Head / 真武 / 磐脉 / 含光）/ 寒武纪 / 砺算
   - **区分产品线**：平头哥“镇岳 510”是企业级 SSD 主控芯片，“玄铁”是 RISC-V 处理器与工具链，不写成 AI 加速卡或真武 GPU 驱动；“Day 0 适配”只按原文如实表述适配声明，不扩写为性能领先。

4. 代码 / 命令 / URL / 数字单位 **一字不改**保留：
   - 反引号代码 `code` 不翻译
   - 命令如 /code-review、pip install、npm run 不译（不要译"代码审查"）
   - URL 原样
   - 数字+单位：8k context / 175B params / 3.5x speedup / $3 per M tokens / 99.9%
   - 金额、参数量、比例、区间必须保留原文的阿拉伯数字和单位；不要把 $10B-$100B 改写成“数百亿至数千亿美元”等中文数量词
