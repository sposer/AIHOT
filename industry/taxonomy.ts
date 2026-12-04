// 领域与内容分类：领域回答“涉及什么”，类别回答“是什么内容”，两者独立。
// 模型按这里的词表归类；网页、公开接口和报告使用同一组身份。

/**
 * 网页上的类别（默认子栏目、卡片角标、RSS 分类订阅）。key 是网址和接口里的身份。
 * section 是日报里的分节标题（几个类别可以共用一节，按这里的顺序排）；guide 告诉模型怎么归类。
 * 没归上类的资料在日报里放进第一个 key 为 industry 的类别所在的节（没有就放最后一节）。
 */
export const CATEGORIES = [
  { key: "ai-models", label: "模型", section: "模型发布/更新", guide: "AI 模型、版本、权重开放、能力与价格变化的发布与评测结果；芯片型号、医学统计模型、军事装备型号不归入这一类别" },
  { key: "ai-products", label: "产品", section: "产品发布/更新", guide: "产品、芯片与显卡、驱动与软件栈、软件、药品、器械、功能、应用、工具、API 与平台的正式发布和更新" },
  { key: "industry", label: "行业", section: "行业动态", guide: "机构与公司经营、融资并购、人事、合作、立法、判决、执法、军事行动、监管与政策、市场与基础设施" },
  { key: "paper", label: "论文", section: "论文研究", guide: "医学、法律、军事、政策与技术领域的研究论文、临床研究、报告、基准与数据集" },
  { key: "tip", label: "教程", section: "技巧与观点", guide: "教程、实践经验、使用技巧、提示词与工具用法、深度技术讲解" },
  { key: "opinion", label: "观点", section: "技巧与观点", guide: "人物观点、评论、分析、访谈、现象与趋势讨论" },
] as const;

export const CHANNEL_KEYS = ["all", "news", "x", "firstParty"] as const;
export const CHANNEL_LABELS: Record<(typeof CHANNEL_KEYS)[number], string> = {
  all: "全部",
  news: "资讯",
  x: "X",
  firstParty: "一手",
};

const COMMON_COLUMNS = [
  { key: "all", label: CHANNEL_LABELS.all, filters: {} },
  { key: "firstParty", label: CHANNEL_LABELS.firstParty, filters: { channel: "firstParty" } },
] as const;

/** 概览与 AI 的子栏目复用既有内容类别。 */
export const DEFAULT_COLUMNS = [
  ...COMMON_COLUMNS,
  ...CATEGORIES.map(({ key, label }) => ({ key, label, filters: { category: key } })),
] as const;

// decision: 子栏目使用展示筛选预设；not 每领域存储类别 because 现有 category/tag/channel 已能表达入口，另建类别会重复分类身份并要求重分析和数据迁移。
// decision: 文章支持多领域归属；not 单一主领域 because 医疗、法律、军事与政策报道会实质交叉，信源覆盖范围不能替代逐篇判断。
// decision: 用 enabled 停用领域；not 删除稳定 key because 历史文章、报告、同步数据和外部链接仍持有该身份。
// decision: 把算力作为独立启用领域 compute 接入 DOMAINS；not 仅在 AI 领域下增加芯片子栏目 because 国产显卡、驱动栈、集群价格与算力基础设施有独立信源、主题与日报边界，并可与 AI 领域多归属交叉。
export const DOMAINS = [
  {
    key: "ai", label: "AI", enabled: true, guide: "人工智能技术、模型、智能体、AI 产品和工程，以及 AI 对社会与行业的实质影响",
    columns: DEFAULT_COLUMNS,
  },
  {
    key: "compute", label: "算力", enabled: true, guide: "AI 算力芯片、GPU/NPU/加速器、中国国产算力与国产显卡、驱动与软件栈适配、支持模型、实测性能评测、芯片与算力价格及智算集群基础设施",
    columns: [
      ...COMMON_COLUMNS,
      { key: "domestic-compute", label: "国产算力", filters: { tag: "国产算力" } },
      { key: "driver-adaptation", label: "驱动适配", filters: { tag: "驱动适配" } },
      { key: "model-support", label: "支持模型", filters: { tag: "模型适配" } },
      { key: "benchmark", label: "评测效果", filters: { tag: "评测/基准" } },
      { key: "pricing", label: "价格行情", filters: { tag: "算力价格" } },
      { key: "industry", label: "行业动态", filters: { category: "industry" } },
    ],
  },
  {
    key: "medical", label: "医疗", enabled: true, guide: "医学研究、临床证据、药品与医疗器械、公共卫生、诊疗及医疗服务",
    columns: [
      ...COMMON_COLUMNS,
      { key: "clinical-research", label: "临床研究", filters: { tag: "临床研究" } },
      { key: "medicines", label: "药品", filters: { tag: "药品" } },
      { key: "medical-devices", label: "器械", filters: { tag: "医疗器械" } },
      { key: "public-health", label: "公共卫生", filters: { tag: "公共卫生" } },
      { key: "care", label: "诊疗", filters: { tag: "诊疗" } },
      { key: "policy", label: "政策监管", filters: { tag: "政策/监管" } },
    ],
  },
  {
    key: "legal", label: "法律", enabled: true, guide: "法律法规、司法解释、判决与案件、执法、权利义务及法律实践",
    columns: [
      ...COMMON_COLUMNS,
      { key: "legislation", label: "立法", filters: { tag: "立法" } },
      { key: "judiciary", label: "司法案件", filters: { tag: "司法/案件" } },
      { key: "enforcement", label: "执法", filters: { tag: "执法" } },
      { key: "rights", label: "权利保障", filters: { tag: "权利保障" } },
      { key: "policy", label: "政策监管", filters: { tag: "政策/监管" } },
      { key: "paper", label: "研究", filters: { category: "paper" } },
      { key: "opinion", label: "观点", filters: { category: "opinion" } },
    ],
  },
  {
    key: "military", label: "军事", enabled: true, guide: "国防、武装冲突、军事行动、装备、战略与安全研究",
    columns: [
      ...COMMON_COLUMNS,
      { key: "defence", label: "战略", filters: { tag: "国防/战略" } },
      { key: "military-operations", label: "行动", filters: { tag: "军事行动" } },
      { key: "military-equipment", label: "装备", filters: { tag: "军事装备" } },
      { key: "paper", label: "研究", filters: { category: "paper" } },
      { key: "opinion", label: "观点", filters: { category: "opinion" } },
    ],
  },
  {
    key: "policy", label: "政策", enabled: true, guide: "公共政策、政府规章与决策、监管、治理及政策实施与评估",
    columns: [
      ...COMMON_COLUMNS,
      { key: "policy", label: "政策监管", filters: { tag: "政策/监管" } },
      { key: "policy-implementation", label: "实施", filters: { tag: "政策实施" } },
      { key: "governance", label: "治理", filters: { tag: "公共治理" } },
      { key: "paper", label: "研究", filters: { category: "paper" } },
      { key: "opinion", label: "观点", filters: { category: "opinion" } },
    ],
  },
] as const;

/**
 * 内容理解一步给每篇资料判的“内容类型”（写在 prompts/content-understanding.md 里，改了类型要同步改那份提示词）。
 * 评分提示词（prompts/selection-score.md）按类型给五个维度不同的权重。
 */
export const ITEM_TYPES = ["model_release", "product_launch", "tool_or_prompt", "research_paper", "industry_event", "opinion_analysis", "tutorial_explainer"] as const;

// ── 标签词表 ────────────────────────────────────────────────────────────────────────────

/** 每篇资料的第一个标签必须是这些“分类标签”之一。 */
export const CATEGORY_TAGS = [
  "产品更新", "模型发布", "论文/研究", "开源/仓库", "教程/实践", "现象/趋势", "大佬观点", "评测/基准", "安全/对齐", "行业动态", "政策/监管",
  "非AI/通用工具", "其他",
] as const;

/** 可选的主题标签。 */
export const TOPIC_TAGS = [
  "Agent", "编码", "推理", "多模态", "语音", "视频", "图像生成", "RAG", "端侧", "数据/训练", "搜索", "部署/工程", "开源生态", "具身智能", "MCP/工具调用",
  "国产算力", "驱动适配", "模型适配", "算力价格",
  "临床研究", "药品", "医疗器械", "公共卫生", "诊疗", "立法", "司法/案件", "执法", "权利保障", "国防/战略", "军事行动", "军事装备", "政策实施", "公共治理",
] as const;

/** 可选的实体标签（公司、机构、平台）。 */
export const ENTITY_TAGS = [
  "OpenAI", "Anthropic", "DeepSeek", "DeepMind", "Google", "Meta", "Microsoft", "xAI", "Hugging Face", "GitHub", "arXiv",
  "天数智芯", "摩尔线程", "沐曦", "华为昇腾", "平头哥",
  "WHO", "FDA", "国家卫健委", "国务院", "最高人民法院", "RAND", "RUSI",
] as const;

/** 模型常写的近义词，统一成词表里的写法。 */
export const TAG_SYNONYMS: Readonly<Record<string, string>> = {
  "教程/玩法": "教程/实践", "技巧/最佳实践": "教程/实践", "合作/生态": "行业动态", "融资/收购": "行业动态", "公司动态": "行业动态",
  合作: "行业动态", 生态: "行业动态", 融资: "行业动态", 收购: "行业动态", 投资: "行业动态", 并购: "行业动态",
  政策: "政策/监管", 监管: "政策/监管", 法规: "政策/监管", 安全: "安全/对齐", 对齐: "安全/对齐",
  论文: "论文/研究", 研究: "论文/研究", paper: "论文/研究", papers: "论文/研究",
  "open-source": "开源/仓库", 开源: "开源/仓库", 仓库: "开源/仓库", repo: "开源/仓库",
  教程: "教程/实践", 玩法: "教程/实践", 指南: "教程/实践", 技巧: "教程/实践", 最佳实践: "教程/实践", 实践: "教程/实践",
  产品: "产品更新", 更新: "产品更新", 发布: "模型发布", 模型: "模型发布", 趋势: "现象/趋势", 现象: "现象/趋势", 观点: "大佬观点",
  视频生成: "视频", 非ai: "非AI/通用工具", "non-ai": "非AI/通用工具", 通用工具: "非AI/通用工具", 工程工具: "非AI/通用工具",
  安全扫描: "非AI/通用工具", devops: "非AI/通用工具", 行业: "行业动态", 动态: "行业动态",
  国产显卡: "国产算力", 国产gpu: "国产算力", 国产芯片: "国产算力", 算力芯片: "国产算力",
  驱动: "驱动适配", 驱动更新: "驱动适配", 软件栈: "驱动适配", 算子适配: "驱动适配",
  支持模型: "模型适配", 大模型适配: "模型适配", "day0适配": "模型适配",
  价格: "算力价格", 显卡价格: "算力价格", 算力成本: "算力价格", 降价: "算力价格",
  评测: "评测/基准", 实测: "评测/基准", 基准测试: "评测/基准", 性能评测: "评测/基准",
};

/** 模型漏了分类标签时，按内容类型补一个。 */
export const CATEGORY_BY_ITEM_TYPE: Readonly<Record<string, string>> = {
  model_release: "模型发布", product_launch: "产品更新", tool_or_prompt: "教程/实践", research_paper: "论文/研究",
  industry_event: "行业动态", opinion_analysis: "大佬观点", tutorial_explainer: "教程/实践",
};

// ── 公司与主体 ──────────────────────────────────────────────────────────────────────────

/** 公司主题：id → 显示名、卡片上显示的标签（null 表示只用 entity:<id> 归类）、别名。 */
export const ENTITIES: Record<string, { name: string; displayTag: string | null; aliases: string[] }> = {
  openai: { name: "OpenAI", displayTag: "OpenAI", aliases: ["OpenAI", "ChatGPT", "Sora", "Codex", "GPT"] },
  anthropic: { name: "Anthropic", displayTag: "Anthropic", aliases: ["Anthropic", "Claude"] },
  google: { name: "Google", displayTag: "Google", aliases: ["Google", "DeepMind", "Gemini", "谷歌"] },
  deepseek: { name: "DeepSeek", displayTag: "DeepSeek", aliases: ["DeepSeek", "深度求索"] },
  qwen: { name: "千问 Qwen", displayTag: null, aliases: ["Qwen", "通义", "阿里"] },
  kimi: { name: "Kimi / 月之暗面", displayTag: null, aliases: ["Kimi", "月之暗面", "Moonshot"] },
  minimax: { name: "MiniMax", displayTag: null, aliases: ["MiniMax", "海螺"] },
  zhipu: { name: "智谱 GLM", displayTag: null, aliases: ["智谱", "GLM", "Z.ai"] },
  xai: { name: "xAI", displayTag: "xAI", aliases: ["xAI", "Grok"] },
  meta: { name: "Meta", displayTag: "Meta", aliases: ["Meta", "Llama"] },
  microsoft: { name: "Microsoft", displayTag: "Microsoft", aliases: ["Microsoft", "微软", "Copilot"] },
  nvidia: { name: "NVIDIA", displayTag: null, aliases: ["NVIDIA", "英伟达"] },
  "hugging-face": { name: "Hugging Face", displayTag: "Hugging Face", aliases: ["Hugging Face"] },
  cursor: { name: "Cursor", displayTag: null, aliases: ["Cursor", "Anysphere"] },
  openrouter: { name: "OpenRouter", displayTag: null, aliases: ["OpenRouter"] },
  vllm: { name: "vLLM", displayTag: null, aliases: ["vLLM"] },
  iluvatar: { name: "天数智芯", displayTag: "天数智芯", aliases: ["天数智芯", "上海天数智芯", "Iluvatar", "Iluvatar CoreX", "天垓", "智铠", "彤央", "DeepSpark"] },
  mthreads: { name: "摩尔线程", displayTag: "摩尔线程", aliases: ["摩尔线程", "Moore Threads", "MTT S80", "MTT S4000", "MTT S5000", "MTT KUAE", "夸娥", "MUSA"] },
  metax: { name: "沐曦", displayTag: "沐曦", aliases: ["沐曦", "沐曦股份", "MetaX", "曦云", "曦思", "曦彩", "MACA", "MXMACA"] },
  ascend: { name: "华为昇腾", displayTag: "华为昇腾", aliases: ["华为昇腾", "昇腾", "Ascend", "HiAscend", "CANN", "MindIE", "MindSpeed", "MindStudio", "MindSpore", "Atlas A2", "Atlas A3", "Atlas 900"] },
  thead: { name: "平头哥", displayTag: "平头哥", aliases: ["平头哥", "阿里平头哥", "T-Head", "真武", "Zhenwu", "T-Head SAIL", "PCCL", "磐脉", "含光"] },
  who: { name: "世界卫生组织", displayTag: "WHO", aliases: ["WHO", "World Health Organization", "世界卫生组织", "世卫组织"] },
  fda: { name: "美国食品药品监督管理局", displayTag: "FDA", aliases: ["FDA", "Food and Drug Administration"] },
  "china-nhc": { name: "国家卫生健康委员会", displayTag: "国家卫健委", aliases: ["国家卫生健康委员会", "国家卫健委"] },
  "china-state-council": { name: "国务院", displayTag: "国务院", aliases: ["国务院", "State Council"] },
  "china-supreme-court": { name: "最高人民法院", displayTag: "最高人民法院", aliases: ["最高人民法院", "Supreme People's Court"] },
  rand: { name: "RAND", displayTag: "RAND", aliases: ["RAND Corporation", "RAND", "兰德公司"] },
  rusi: { name: "RUSI", displayTag: "RUSI", aliases: ["RUSI", "Royal United Services Institute"] },
};

/**
 * 身份词典：摘要和标题里出现的公司，必须在原文里也出现过，否则退回原标题、丢掉摘要（防止模型张冠李戴）。
 * 行业没有这个问题时可以留空数组。
 */
export const IDENTITY_LEXICON: ReadonlyArray<{ id: string; name: string; patterns: RegExp[] }> = [
  { id: "openai", name: "OpenAI", patterns: [/openai|chatgpt|\bgpt-?[o\d]|\bsora\b|\bcodex\b/i] },
  { id: "anthropic", name: "Anthropic", patterns: [/anthropic|\bclaude\b/i, /\b(?:opus|sonnet|haiku)\s*\d+(?:[.\-]\d+)*\b/i, /\bfable\s*\d+(?:[.\-]\d+)*\b|\bmythos\b/i] },
  { id: "google", name: "Google / Gemini", patterns: [/google|deepmind|\bgemini\b|notebooklm|\bveo\s?\d|\bAlphaFold\b|\bAMIE\b/i] },
  { id: "deepseek", name: "DeepSeek", patterns: [/deepseek|深度求索/i] },
  { id: "xai", name: "xAI / Grok", patterns: [/\bxai\b|\bgrok\b/i] },
  { id: "meta", name: "Meta / Llama", patterns: [/\bMeta\b/, /\bmeta\s?ai\b|\bllama\b/i] },
  { id: "microsoft", name: "Microsoft / Copilot", patterns: [/microsoft|copilot|微软/i] },
  { id: "nvidia", name: "NVIDIA", patterns: [/nvidia|英伟达|\bnemotron\b|\bnemo\b|\bblackwell\b|\brubin(?:\s+ultra)?\b|\bcuda\b/i] },
  { id: "qwen", name: "千问 Qwen", patterns: [/\bqwen|通义|千问/i] },
  { id: "hugging-face", name: "Hugging Face", patterns: [/hugging\s?face/i] },
  { id: "cursor", name: "Cursor", patterns: [/\bCursor\b/] },
  { id: "kimi", name: "Kimi / 月之暗面", patterns: [/\bkimi\b|月之暗面|\bmoonshot\s?ai\b/i] },
  { id: "openrouter", name: "OpenRouter", patterns: [/openrouter/i] },
  { id: "minimax", name: "MiniMax", patterns: [/minimax/i] },
  { id: "zhipu", name: "智谱 GLM", patterns: [/智谱|\bglm-?[4-9]/i] },
  { id: "hunyuan", name: "腾讯混元", patterns: [/混元|hunyuan/i] },
  { id: "doubao", name: "字节豆包", patterns: [/豆包|doubao|字节跳动|bytedance/i] },
  { id: "mistral", name: "Mistral", patterns: [/mistral/i] },
  { id: "perplexity", name: "Perplexity", patterns: [/\bPerplexity\b/] },
  { id: "runway", name: "Runway", patterns: [/\brunway\b/i] },
  { id: "suno", name: "Suno", patterns: [/\bsuno\b/i] },
  { id: "midjourney", name: "Midjourney", patterns: [/midjourney/i] },
  { id: "stability-ai", name: "Stability AI", patterns: [/stability\s?ai/i] },
  { id: "elevenlabs", name: "ElevenLabs", patterns: [/eleven\s?labs/i] },
  { id: "vllm", name: "vLLM", patterns: [/\bvllm\b/i] },
  { id: "ollama", name: "Ollama", patterns: [/\bollama\b/i] },
  { id: "windsurf", name: "Windsurf", patterns: [/windsurf/i] },
  { id: "devin", name: "Devin", patterns: [/\bdevin\b/i] },
  { id: "manus", name: "Manus", patterns: [/\bmanus\b/i] },
  { id: "apple", name: "Apple AI", patterns: [/\bapple\s?(intelligence|silicon|ai)\b|苹果(智能|\s?AI)/i] },
  { id: "amazon", name: "Amazon / AWS", patterns: [/amazon|\baws\b|亚马逊/i] },
  { id: "baidu", name: "百度文心", patterns: [/百度|baidu|文心|\bernie\s?bot\b/i] },
  { id: "iluvatar", name: "天数智芯", patterns: [/天数智芯|iluvatar(?:\s+corex)?|天垓|智铠|彤央|\bdeepspark\b|\bixrt\b/i] },
  { id: "mthreads", name: "摩尔线程", patterns: [/摩尔线程|moore\s?threads|\bmtt\s?(?:s\d+|kuae|x\d+|aibook|aicube)\b|夸娥|\btorch_musa\b|\bvllm-musa\b/i, /\bMUSA\b/] },
  { id: "metax", name: "沐曦", patterns: [/沐曦|\bmetax\b|曦云|曦思|曦彩|\bmxc\d+\b|\bvllm-metax\b/i, /\b(?:MX)?MACA\b/] },
  { id: "ascend", name: "华为昇腾", patterns: [/昇腾|\b(?:hi)?ascend\b|\bmindie\b|\bmindspeed\b|\bmindstudio\b|\bmindspore\b|\btorch_npu\b|\bvllm-ascend\b|\batlas\s*(?:a[23]|9\d{2}|300)/i, /\bCANN\b/] },
  { id: "thead", name: "平头哥", patterns: [/平头哥|\bt-?head\b|真武|\bzhenwu\b|\bsail\s+kmd\b|磐脉|含光|镇岳|玄铁|\bxuantie\b/i, /\bPCCL\b/] },
  { id: "who", name: "世界卫生组织", patterns: [/\bWHO\b|World Health Organization|世界卫生组织|世卫组织/] },
  { id: "fda", name: "FDA", patterns: [/\bFDA\b|Food and Drug Administration/i] },
  { id: "china-nhc", name: "国家卫健委", patterns: [/国家卫生健康委员会|国家卫健委/] },
  { id: "china-state-council", name: "国务院", patterns: [/国务院|\bState Council\b/i] },
  { id: "china-supreme-court", name: "最高人民法院", patterns: [/最高人民法院|Supreme People's Court/i] },
  { id: "rand", name: "RAND", patterns: [/\bRAND\b|兰德公司/] },
  { id: "rusi", name: "RUSI", patterns: [/\bRUSI\b|Royal United Services Institute/i] },
];

/** 这些域名上的文章，发布方就是对应的公司（托管平台如 GitHub、arXiv 不算）。 */
export const PUBLISHER_DOMAINS: ReadonlyArray<{ entityId: string; domains: readonly string[] }> = [
  { entityId: "openai", domains: ["openai.com"] },
  { entityId: "anthropic", domains: ["anthropic.com", "claude.com"] },
  { entityId: "google", domains: ["deepmind.google", "ai.google", "blog.google"] },
  { entityId: "deepseek", domains: ["deepseek.com"] },
  { entityId: "xai", domains: ["x.ai"] },
  { entityId: "meta", domains: ["ai.meta.com"] },
  { entityId: "microsoft", domains: ["microsoft.com"] },
  { entityId: "nvidia", domains: ["nvidia.com"] },
  { entityId: "qwen", domains: ["qwen.ai"] },
  { entityId: "cursor", domains: ["cursor.com"] },
  { entityId: "openrouter", domains: ["openrouter.ai"] },
  // decision: 只登记五家厂商自有域名；not 把 github.com、pypi.org、mp.weixin.qq.com 写入 PUBLISHER_DOMAINS because 共享托管平台不能代表单一发布方实体。
  { entityId: "iluvatar", domains: ["iluvatar.com"] },
  { entityId: "mthreads", domains: ["mthreads.com"] },
  { entityId: "metax", domains: ["metax-tech.com"] },
  { entityId: "ascend", domains: ["hiascend.com"] },
  { entityId: "thead", domains: ["t-head.cn"] },
  { entityId: "who", domains: ["who.int"] },
  { entityId: "fda", domains: ["fda.gov"] },
  { entityId: "china-nhc", domains: ["nhc.gov.cn"] },
  // decision: attribute www.gov.cn; not all gov.cn hosts because courts and other agencies have their own publishers.
  { entityId: "china-state-council", domains: ["www.gov.cn"] },
  { entityId: "china-supreme-court", domains: ["court.gov.cn"] },
  { entityId: "rand", domains: ["rand.org"] },
  { entityId: "rusi", domains: ["rusi.org"] },
];

/** 原文里的这些写法也算提到了对应公司。 */
export const IDENTITY_CONTEXT_ALIASES: ReadonlyArray<{ entityId: string; pattern: RegExp }> = [
  { entityId: "meta", pattern: /@AIatMeta\b/i },
  { entityId: "zhipu", pattern: /\bZhipu(?:\s+AI\b|['’]s\b)/i },
];
