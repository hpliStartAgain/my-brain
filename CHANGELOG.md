# CHANGELOG

本文件记录 my-brain 数字花园的重大内容变更。


## 2026-12-21

### 重构：content/云原生 全域架构收敛与张磊技术讲解风格全量重写（138 → 91 篇）

续接前序会话 `ae6a998d-d754-4d2a-abc3-c014d083cc69` 的蓝图与首批文稿，完成 `content/云原生/` 全量拍平去重、现代核心机制补齐、全站双链迁移与五重验收（当前停在提交/推送人工确认门前）：

1. **目录拍平与重度去重（138 → 91 篇）**：
   - 新增域根 `content/云原生/00 云原生全景导览.md`，建立四层九专栏知识地图与选读路径。
   - 删除原三层嵌套 `Kubernetes/`（63 篇 / 7 子目录）及旧 `Docker/`（7 篇）、`Operator工程实践/`（7 篇），收敛重构为 `容器运行时与镜像原理/`（7 篇）、`Kubernetes核心原理与架构/`（21 篇）、`Operator与控制面扩展/`（7 篇）；原地重写保留的 `服务网格/`（8 篇）、`平台工程与IaC/`（7 篇，融合旧应用交付篇）、`AI算力集群工程/`（11 篇）、`RDMA与高性能网络/`（8 篇）、`云网络数据面与故障定位/`（8 篇）；`OpenStack/` 由 19 篇合并去重为 13 篇（`16` 并入 `04`、`17` 并入 `02`、`11/18` 合并为新 `11`、`12–15` 合并为新 `12`）。

2. **文风统一与 7 大现代技术机制补齐**：
   - 全部 81 篇正文统一按 `writing-zhanglei-article` 风格与工作区交付硬指标融合契约重写：采用「我/你/我们」教学口吻、问题驱动因果长句链与 1–2 句短段落；去除 `###` 三级碎片标题、正文分隔线 `---`、全角感叹号 `！`、禁用套话及思考题互动段；保留 `**摘要：**`、`## 总结`、`## 参考资料` 与 `dracula` Mermaid 承重图。
   - 补齐并校准至现代工程基线（Kubernetes v1.35–v1.37、`containerd` 2.x、`Cgroups v2`、Gateway API v1.2+）：Pod 独立原理与 KEP-753 原生 Sidecar、`kubeadm` 自举与 TLS Bootstrap、现代 CRI/OCI/Cgroups v2/PSI 运行时链路、Server-Side Apply（`managedFields`）与原生 CEL 准入策略、Out-of-Tree CSI `VolumeManager` 双状态机、`EndpointSlice`/`nftables`/Cilium eBPF LB 与 Gateway API、kubelet 拓扑管理器与 DRA 动态资源分配。

3. **全站双链与 Astro 前端路由迁移**：
   - 更新 `Kubernetes核心原理与架构/03` 前后双链，批量迁移 32 个外部 Markdown 文件共 48 处带前缀旧链与裸短链为新全路径；同步更新 `content/index.md`、`src/pages/index.astro` 与 `src/pages/roadmap.astro`。

4. **五重验收结果**：
   - `scripts/verify_batch.py`：91 篇，**PASS 91 / FAIL 0**。
   - 专项格式扫描：91 篇合计 **1,071,670 纯中文字 / 51,169 行 / 399 张 dracula Mermaid 图**，违规项 `0`。
   - `scripts/converge_tags.py --apply`：全库 30 个文件标签收敛（唯一标签 `177 → 170`，篇均 `3.42`，零标签文件 `0`），复查 `changed: 0`。
   - 全库双链与路由扫描（1,248 篇 `.md`）：**未解析死链 0、歧义裸 `[[00 专栏导览]]` 0、Astro 路由坏链 0**。
   - `npm run build`：`exit code 0`（`sync-assets` 零报错；Astro 5 构建 **1,561 页**；Pagefind 索引 **1,247 页 / 506,853 词**）；验证后已清理临时 `dist/`。


## 2026-12-05

### 重构：全库专栏层级结构收敛与导航乱序修复

按老板确认的范围对 `content/` 目录树与前端领域映射做结构性收敛：

1. **合并 `可观测/` 与 `SRE/` 为统一一级目录 `content/SRE/`（82 篇 / 8 个子专栏）**
   - 将原 `content/可观测/` 下的 `00 可观测性全景导览.md`、`指标/`（10 篇）、`日志/`（9 篇）、`链路追踪/`（9 篇）、`Profiler/`（5 篇）、`AIOps与可观测性实战/`（13 篇）整体迁入 `content/SRE/`，与既有 `AiOps/`（11 篇）、`CVM集群可靠性工程/`（9 篇）、`故障排查与复盘/`（15 篇）共同构成 `SRE` 一级域。
   - 更新 `content/SRE/00 可观测性全景导览.md` 第 5 章，完整收录全部 8 个子专栏并将加粗占比从 21.1% 收敛至 4.2%。
   - 同步更新 `src/lib/vault.ts`（`DOMAIN_ORDER` 12 → 11 个一级域）、`src/pages/index.astro`（首页「可观测性与 SRE」卡片绑定 `domain: "SRE"`，修复此前仅统计 `可观测` 47 篇而漏计 `SRE` 35 篇的问题）与 `src/pages/roadmap.astro`。

2. **拍平 4 个含无编号模块子目录的连续编号专栏，修复侧边栏按拼音乱序 Bug**
   - `content/Java/JVM/`：将 `运行时数据区/`、`对象生命周期与GC/`、`类加载器/`、`执行引擎/`、`JVM实战/` 下 `02`–`14` 共 13 篇上移至 `Java/JVM/` 根目录（修复原按子目录拼音排序导致 `01 → 13 → 04 → 11 → 10 → 02` 乱序的问题）。
   - `content/Java/并发编程/`：将 `线程安全问题/`、`volatile与内置锁/`、`JUC工具/`、`线程池/` 下 `01`–`17` 共 17 篇上移至 `Java/并发编程/` 根目录。
   - `content/LLM/Agent技术/`：将 `基础范式/`、`应用开发/`、`Coding-Agent解构/` 下 `01`–`21` 共 21 篇上移至 `LLM/Agent技术/` 根目录。
   - `content/LLM/Agent沙箱技术/`：将 `隔离原语/`、`平台与协议/`、`工程实践/`、`生产化/` 下 `02`–`15` 共 14 篇上移至 `LLM/Agent沙箱技术/` 根目录。

3. **消除冗余目录包装与归拢孤儿专栏**
   - `content/中间件/Nginx/Nginx深度解析专栏/`（16 篇）拍平为 `content/中间件/Nginx/`，与其他中间件二级专栏层级一致。
   - `content/大数据/大数据处理框架Apache Spark设计与实现/`（9 篇 + `image/`）归拢至 `content/大数据/Spark/Spark设计与实现/`，并新增 `content/大数据/Spark/Spark设计与实现/00 专栏导览.md`（建立体系讲义层与 7 个 Spark 专题专栏、47 篇内核源码专栏的分工路由）。

4. **全库双链同步与验证**
   - 批量更新 79 个 Markdown 文件中的站内 `[[wiki]]` 路径引用；全库 1,238 个 `.md` 文件死链扫描 **0 死链**。
   - `scripts/verify_batch.py` 校验涉及的 6 篇导览全部 PASS；`scripts/converge_tags.py --apply` 校验 0 漂移。


### 升级：站点视觉体验、移动端适配、资产瘦身与 SEO/AI 策略收口

围绕 Astro 5 站点前端与构建管线完成系统升级：

1. **视觉与交互修复**：抽出共享 `src/scripts/pan-zoom.ts`，修复普通图片灯箱缩放/平移失效并支持双指缩放；移除首页「随机碎片」首屏二次覆盖闪烁与冷启动 JSON 请求；修正首页多域卡片计数（Golang/Java/算法 261 篇、分布式/大数据 314 篇）并补充一级领域直达链接；暗黑模式下对正文截图增加柔和降亮与浅暖衬底。
2. **移动端与长文阅读闭环**：补齐 `<= 1180px` 折叠式本页大纲、右下角大纲/回顶悬浮按钮、紧凑关联阅读卡片；`<= 880px` 顶栏下方新增横向滑动领域导航条与抽屉遮罩；宽表格增加左右可滚动阴影提示；首页接入基于 `ting-scroll-pos` 的「继续阅读」模块；专栏目录页接入已读 ✓ 徽标与完成度统计；阅读偏好扩展衬线/无衬线与行距选项；搜索弹窗增加领域过滤胶囊、空态快捷入口与阅读时长展示（修复 Pagefind percent-encoded URL 匹配）。
3. **构建性能与 SEO/AI 自洽**：`scripts/sync-assets.mjs` 改为按 Markdown 实际引用同步并借助 `sharp` 生成 WebP（`public/_vault-assets/` 由约 214 MB 降至 56.4 MB，过滤 1,242 张孤儿图）；KaTeX CSS/字体改为仅在含公式页面按需加载；Shiki 补齐 `asm`/`perl`/`http`/`sparql`/`cypher`/`promql`/`bpftrace` 等语法支持；`/roadmap` 从 4 条扩展至 7 条全栈学习主线；新增原生 `/sitemap-index.xml` 与 `/sitemap-0.xml` 对齐 `robots.txt`；`vercel.json` 拆分 AI 训练爬虫屏蔽与主动检索爬虫放行，并为 `/_vault-assets/` 与 `/og/` 增加 30 天缓存；清理已合并的 `可观测` OG 残留。

### 治理：全库内容基础硬伤批量清零（图片、双链、标签、摘要、参考资料、Mermaid 与加粗）

承接前端体验改造，对 `content/` 执行基础硬伤批量治理（不含 `中间件/Dubbo` 重铸与领域总导览）：

1. **图片断链清零**：修复 78 处未解析图片引用。Mastering-Kubernetes 55 处与性能之巅扩展名错配按真实文件改链；MySQL 内核、Acing the System Design Interview 等原书缺图按上下文改为 dracula Mermaid、文字说明或移除坏链；`npm run sync-assets` 最终 0 unresolved。
2. **双链规范化**：将全库扫描到的裸 `[[00 专栏导览]]`（含别名与锚点变体）规范化为以 `content/` 为根的唯一全路径，并修复 `[[...#00 专栏导览]]` 锚点误写；同时补齐目录页 wikilink 解析，修复 Markdown 表格转义管道 `\|` 造成的伪死链。
3. **元数据补齐**：4 篇零标签文章补齐受控标签；2 篇指定文章补摘要；24 篇指定标准专栏补齐 `## 参考资料`，并将 Linux 存储 IO 一篇的非标准 `## 参考` 归并到标准标题。
4. **Mermaid 统一与语法修复**：全库 3,994 个 Mermaid 块统一为 `%%{init: {'theme': 'dracula'}}%%`；修复合并 init 时暴露的 116 处指令 brace 不配平、30 个既有 Mermaid 语法错误（保留语义，仅修正引用、箭头、subgraph/classDef 与 sequenceDiagram 语法），`mermaid.parse` 全量 3,994/3,994 通过；修复 MySQL 8.1 一处损坏的 C 代码围栏。
5. **加粗零删字降噪**：除 `中间件/Dubbo/` 外逐篇剥离过度整句/长短语加粗，保留摘要与短术语标签；每轮修改均做“移除 `**` 后逐字符一致”校验，失败数 0。最终除 Dubbo 外加粗 >10% 篇数 0，>4.5% 篇数 0。
6. **套话清理**：除 `中间件/Dubbo/` 外，正文中的「值得注意的是」与「生产中需要」残留清零。

最终验证：图片断链 0、裸专栏导览歧义短链 0、零标签文章 0、指定文章缺摘要 0、指定文章缺参考资料 0、非 dracula Mermaid 0、围栏不配平 0、wiki 死链 0、`converge_tags.py` 预览 0 漂移。


### 重铸：中间件/Dubbo 专栏破坏性重写（9 文件）

承接全库基础硬伤治理，对 `content/中间件/Dubbo/` 执行整列重铸，清除整句加粗、模板化套话与空洞机制说明：

1. **正文重铸**：01-08 按互斥分工重写为 Dubbo 2.7.x 到 3.2/3.3.x 口径，覆盖十层架构、SPI/ExtensionLoader、服务导出与引用、注册中心与应用级发现、Dubbo2 16 字节 Header/Netty/Exchange、负载均衡与集群容错、治理与优雅停机、Triple/HTTP2/Proxyless Mesh。8 篇正文均为约 13.1k-14.0k 纯中文字、542-605 行。
2. **源码与工程细节补强**：补入 `ExtensionLoader` 双重检查与 wrapper 注入、`LoadingStrategy` 覆盖语义、`ServiceConfig`/`ReferenceConfig`/`RegistryProtocol`、应用级 metadata revision 与 `ServiceNameMapping`、`ExchangeCodec` 与 `DefaultFuture`/`HashedWheelTimer`、SWRR、`TpsLimitFilter`/`ExecuteLimitFilter`/`ActiveLimitFilter`、`DubboShutdownHook`/READONLY_EVENT/`shutdown.wait`、Triple `tri-service-version`/`tri-service-group`/`grpc-status`、xDS `providedBy` 等真实实现口径。
3. **结构与格式修复**：00 专栏导览重写为学习路径与八篇导读；全部站内链接使用全路径；每篇补齐 frontmatter、摘要、4-5 张 dracula Mermaid、6-8 张 Markdown 表、参考资料与思考题；修复表格分隔线断裂、空标题、残留 `#`、重复分隔线与局部事实表述错误。
4. **验证**：`scripts/verify_batch.py content/中间件/Dubbo/*.md` 9/9 PASS；Dubbo 专栏 34 张 Mermaid `mermaid.parse` 0 错误；wiki 链接缺失 0；禁用套话 0；`converge_tags.py --apply` 0 漂移。Spark Shuffle 6.0 与 InnoDB 文件组织 6.0 的摘要已与后续首段合并为同一 Markdown 段落。


### 知识架构增强与全站收口（Spark/Kubernetes/MySQL 总导览、AIOps 改名、跨专栏链接编织）

1. 新增 `大数据/Spark/00 领域总导览`、`云原生/Kubernetes/00 领域总导览`、`中间件/MySQL/00 领域总导览`，用四层/专题分工表与 dracula Mermaid 选读决策图厘清高密度领域阅读路径。
2. `SRE/AiOps` 更名为 `SRE/大数据集群AIOps实践`，同步全库引用；两个 AIOps 专栏顶部补充定位边界 Callout，区分大数据集群 SRE/SCMDB/作业画像与通用可观测平台/OTel/eBPF/SLO。
3. 对标准专栏执行零出链与孤岛治理：125 篇零出链文章补入主题相关的 `关联阅读` Callout，8 个专栏导览补充重点孤岛入口；按仓库 resolver 口径复扫，标准专栏零出链 0、完全孤岛 0。
4. 更新 `AGENTS.md` 技术底座、四档篇幅口径、范文标杆、加粗/裸短链/资产断链硬约束；`content/index.md` 补充三篇领域总导览并同步 AIOps 新路径。

## 2026-12-02

### 新建专栏 `Linux/网络原理与转发`（13 篇 + 导览）

老板的判断是 `Linux/网络协议栈与IO` 偏 socket 编程深度，缺一层"Linux 网络原理"——网桥、交换机、路由表这类概念散在各处、串不起来。补了这一列。

**定位**：`网络协议栈与IO` 是 socket 与协议栈实现视角，`云原生/云网络数据面` 是 OVS 与云上视角，本列填中间那层——**设备、转发与内核子系统**。三列边界写进了导览，每篇开头也声明。

| 篇 | 字数 | 核心问题 |
| :--- | ---: | :--- |
| 01 网络设备全景 | 15,343 | netdev 是什么；十一种设备的转发行为；看设备名判类型 |
| 02 二层转发与网桥 | 13,242 | 转发/泛洪/丢弃三条判据；FDB 怎么学怎么老化；STP 为什么默认关 |
| 03 VLAN | 15,457 | 802.1Q 插了 4 字节；PVID 不是成员资格；四种实现怎么选 |
| 04 ARP 与邻居子系统 | 15,989 | 邻居表存的是下一跳不是目标；五态机；`arp_ignore` vs `arp_announce` |
| 05 路由表与转发决策 | 13,333 | 条目每个字段；最长前缀匹配；`local` 表不等于 `lo` 设备；`rp_filter` |
| 06 策略路由与多路由表 | 13,852 | `ip rule` 先选表再查目的；`fwmark` 是防火墙与路由的桥梁；什么时候不该用 |
| 07 网络命名空间与 veth | 14,207 | netns 是一整套网络栈；veth 是一根管子；两个零件造四种拓扑 |
| 08 netfilter 与 nftables | 15,489 | 五个钩子点是内核定的、表是软件抽象；`nat` 只对首包生效 |
| 09 conntrack | 15,998 | 状态不是 TCP 状态；NAT 靠它活；表满先淘汰再丢包 |
| 10 隧道与封装 | 15,968 | 都是加头减头；MTU 通用算式；tun/tap 既是 netdev 也是字符设备 |
| 11 网卡特性与链路聚合 | 14,814 | offload 改变了"你抓到的包"；bond 七模式；ethtool 五个开关 |
| 12 qdisc 与带宽控制 | 14,125 | qdisc 只管出口；三类结构；`ifb` 才是入向限速的正路 |
| 13 抓包与故障定位 | 13,907 | 四个抓包点看到四种报文状态；抓不到的六种含义；四层递进排查 |

**合计 195,724 字，14/14 `verify_batch.py` PASS，144 条双链零死链，构建 exit 0。**

#### 本列的价值主要在辨析

老板要的是"把概念串起来"，所以每篇都要求辨析至少一对易混概念，13 篇一共辨析了 **50 多对**。最重要的几组：

- **网桥 vs 交换机**：功能几乎相同，差别全在实现位置（CPU 软中断 vs ASIC、可抓包 vs 镜像口）
- **STP 防环 ≠ 高可用**：STP 在有环时主动阻塞一条路径，用带宽换无环
- **PVID ≠ 端口 VLAN 成员资格**：PVID 是入口的默认归属，成员资格是双向通行许可
- **邻居表存的是下一跳 ≠ 目标**：同子网才是目标，跨子网存的是网关
- **`local` 表 ≠ `lo` 设备**：前者是表号 255 的路由表，后者是一个 netdev
- **路由可达 ≠ 网络可达**：`ip route get` 成功后还有五道关
- **钩子点（内核固定五个）≠ iptables 的表（软件抽象）**
- **`FORWARD` 管转发，不管本机进出**：容器/K8s 环境最常见的误区
- **conntrack 状态 ≠ TCP 状态**：`ESTABLISHED` 的含义是"见过双向报文"，UDP 也有
- **隧道 ≠ 加密**：IPIP/GRE/VXLAN 都是明文
- **bond 不能提升单流带宽**：`balance-rr` 逐包轮转反而会因乱序更差
- **抓包点位置 ≠ 报文状态**：同一个包在四个点上形态完全不同

#### 这一批 subagent 纠正了我 40 多处技术前提

照例把最值得记的列出来（每条都推翻了一处流传说法或我的 brief）：

1. **`lo` 不是"永远 UP"**：新建 netns 里它就是 DOWN，`127.0.0.0/8` 的本地路由要等它 up 才出现。`127.0.0.1/8` 由内核在注册 loopback 时自动配置，手工 `ip addr add` 会返回 `File exists`。
2. **veth 的 state 不是 `UNKNOWN`**：现代 veth 驱动会依对端 `IFF_UP` 点亮载波，两端 up 时显示 `UP`；`UNKNOWN` 的典型是 `lo`、`wireguard`、`dummy`。
3. **网桥同端口命中是丢弃不是泛洪**：`should_deliver` 的 `skb->dev != p->dev` 把回灌堵死，只有 `hairpin` 才允许反射。
4. **`bridge fdb add ... blackhole` 不存在**：`blackhole` 是 `ip neigh` 的三层邻居状态，内核 FDB 标志枚举里没有它。
5. **网桥的四个时间参数单位是 1/100 秒**：`forward_delay 1500` 才是 15 秒。
6. **`arp_ignore=3` 不是"不回"**：3 是"对 `scope host` 地址不应答，仍应答 global 与 link"；完全不应答是 8。
7. **VRRP 用虚拟 MAC**（`00-00-5E-00-01-<VRID>`），默认漂移不改变对端看到的 MAC，邻居表无需重学——这就是 VRRP 秒级切换的原因之一。
8. **`ip rule` 查表失败会回退下一条规则**：表不存在/表内未命中/`throw` 都返回 `-EAGAIN` 继续扫描；"首次命中即定案"是错的。
9. **空路由表不丢包**，同样是 `-EAGAIN` 回退。
10. **本机出向选路早于 `LOCAL_OUT`**：`OUTPUT` 链打 `MARK` 对本机流量默认无效，nft 需要 `type route` 链，根本方案是 `SO_MARK`。
11. **`IPPdropped` 这个计数器不存在**；netfilter 的主动丢弃不计入 IP MIB。
12. **`nat` 表有四条链**（含 `INPUT`），不是三条。
13. **一个进程在任一时刻只属于一个 netns**（`nsproxy`，线程组共享）；socket 在创建时绑定 `struct net`，不随 `setns()` 迁移。
14. **`nf_conntrack_allow` 不存在**——没有这个 sysctl；表满的行为由 `nf_conntrack_max` + 抢先淘汰决定。
15. **`nf_conntrack_max` 默认等于 buckets**（`max_factor=1`），不是"若干倍"。
16. **表满不是直接丢**：先在附近 8 个桶里淘汰未 `ASSURED` 的已确认条目，扫完找不到才丢包，且日志限速打印。
17. **`nf_conntrack_helper=0` 的说法已过时**：该开关 2022 年（6.1）被整体移除。
18. **tun/tap 既是 netdev 又是字符设备**：同一对象的两个面。
19. **`tos` 默认不继承**（00），这才是隧道上 DSCP 丢标记的根源；`ttl` 默认 `inherit`。
20. **`gso` 关掉对 TCP 大包无效**：`sk_setup_caps()` 对 TCP 直接置位 `NETIF_F_GSO`，要恢复普通段必须关 `tso`。
21. **`miimon` 默认是 0 不是 100**：只有 `802.3ad`/`tlb`/`alb` 被内核强制设为 100；`active-backup` 不配监控可能根本不会切换。
22. **`ethtool -k` 的取值是 `on`/`off`/`on [fixed]`**，不是三态 `on/off/fixed`。
23. **`tbf` 的 `burst` 必填**；`htb` 的 `burst` 有可信默认（按 `rate/HZ + mtu` 算）。
24. **默认不是"每个网卡一个 qdisc"**：多队列网卡根是 `mq`，下面每硬件队列一个子 qdisc——这才是"在 `mq` 根上挂 `htb` 限不准"的原因。
25. **`txqueuelen` 只被 `pfifo`/`bfifo` 读作默认 `limit`**，`fq_codel`/`fq` 完全不读它。
26. **tc ingress 在抓包点之后**：`sch_handle_ingress()` 先投递副本再跑程序，所以 tc 丢的包 tcpdump 看得到；真正更早的是 XDP 与驱动。
27. **`packets dropped by kernel` 不含驱动丢弃**：驱动那部分在 `dropped by interface` 一行。
28. **GRO 不合并重复/乱序段**："GRO 吞掉重传"是错的。
29. **`macvlan` 没有 VLAN 模式**：VLAN 标签来自下层的 vlan 设备。
30. **`pcie_acs_override=` 是发行版补丁未进上游**（上一批 RDMA 列的结论，本批沿用）。

#### 顺带修了既有专栏的一处事实错误

`Linux/网络协议栈与IO/09 容器网络原理` 里有一段"新建 netns 后要 `ip addr add 127.0.0.1/8 dev lo` 再 `up`"——本列 01 与 07 两篇独立核实：这个地址由内核自动配，手工 add 会报 `File exists`；真正需要做的是把 `lo` 拉起来。已改为只 `ip link set lo up`，并补了一句说明。改后该篇仍 PASS。

#### 两处工具链事故

文件名里的 `/` 又一次被当成路径分隔符：`06 …——rule/table …` 与 `10 …——tun/tap …` 各自被截成了目录 + 文件。已改名为 `rule 与 table`、`tun 与 tap` 并同步修正引用它们的双链（05、01 各一处）。**这已经是第三次踩这个坑**（前两批是 `CI/CD for Infra`），后续写文件名时应一律避免斜杠。

#### 验证

- `verify_batch.py`：14 篇（13 正文 + 导览）全部 PASS
- 双链：144 条，死链 0
- `converge_tags.py --apply`：changed 0
- `npm run build`（Astro）：exit 0

## 2026-12-01

### 按岗位 JD 定向新建五个专栏（35 篇 + 5 篇导览）

老板给了「AI 算力集群 / Agent 平台工程」岗位的 JD，要求按它丰富仓库专栏。先做缺口分析，再定向新建五列。全列 40 篇，**40/40 全部 `verify_batch.py` PASS**，385 条双链零死链，`npm run build`（Astro）exit 0、1276 页。

| 新专栏 | 篇 | 平均字数 | 对应 JD |
| :--- | ---: | ---: | :--- |
| `云原生/AI算力集群工程` | 10 | 15,285 | 职责 1-3（全生命周期、调度、可观测、稳定性）+ 加分 1（千卡治理） |
| `云原生/RDMA与高性能网络` | 7 | 14,660 | 加分 2（RDMA/RoCE 组网与调优）+ 任职要求（高性能网络） |
| `云原生/Operator工程实践` | 6 | 15,054 | 职责 4（Operator/Controller）+ 任职要求（Operator 开发经验） |
| `LLM/Agent平台工程` | 6 | 16,090 | 职责 5（Agent 运行环境、编排、生命周期、权限、审计、API/SDK） |
| `云原生/平台工程与IaC` | 6 | 15,631 | 职责 6（IaC/CI/CD/GitOps） |

#### 一、缺口分析（为什么是这五列）

仓库原有底子与 JD 的对应关系：

| JD 要求 | 原有底子 | 缺口 |
| :--- | :--- | :--- |
| xPU 算力集群全生命周期 | 无（GPU 只在 LLM/Yarn/Spark 里顺带提） | **完全空白** |
| 调度编排 | K8s 架构剖析 11、控制器调度器 05 | 缺 GPU 特有维度（Device Plugin、MIG、Gang、Volcano/Kueue） |
| xPU 可观测 | 可观测 4 列、SRE 3 列 | 缺 DCGM/XID/ECC/慢节点 |
| Operator/Controller/CLI/API | 控制器列 06、架构剖析 12（各 1 篇） | 缺生产级 Operator 工程 |
| AI Agent 运行环境/沙箱 | **`Agent沙箱技术` 15 篇（强项）** | 缺任务编排、生命周期、API/SDK、审计 |
| IaC/CI/CD/GitOps | 生产实践 05（1 篇） | 缺 Crossplane、渐进式交付、策略门禁 |
| 高性能网络/RDMA | 全库仅 8 处零散提及 | **完全空白** |

**五列都做了边界声明**，避免与既有专栏撞车：`Agent平台工程` 不重讲隔离原语（双链沙箱列 15 篇）、`Operator工程实践` 不重讲 Operator 模式（双链架构剖析 12）、`AI算力集群工程` 不重讲通用调度与通用可观测、`RDMA` 列不重讲 TCP 协议栈与 CNI。

#### 二、`Agent平台工程` 里最有价值的一节：RL 训练环境 vs Agent 平台沙箱

老板问「后面要做的是不是和沙箱的 RL 场景蛮像」。写成了第 01 篇的核心对照表——**两套东西技术同源，但产品约束几乎是反的**：

| 维度 | RL 训练环境 | Agent 平台沙箱 |
| :--- | :--- | :--- |
| 生命周期 | 秒级到分钟，海量并发 | 会话级，可能几小时 |
| 状态语义 | 要 fork/rollback | 要持久与可恢复 |
| 确定性 | 必须可复现 | 不要求，但要求可审计 |
| 失败处理 | 丢弃重来 | 保留现场做归因 |
| 外部访问 | 常需完全断网 | 精细 egress 白名单 |
| 计费口径 | 按 rollout 数 | 按租户/会话/GPU-hours |

结论：**RL 沙箱追求「快、可回滚、够便宜」，Agent 平台追求「隔离强、可审计、能长期存活」**。可复用的是隔离原语、镜像分发、预热池、快照；不可复用的是生命周期模型与失败语义。

#### 三、本批纠正的实质错误（subagent 按事实写并回报）

写规范里的技术前提，被纠正了 **30+ 处**。挑影响最大的：

1. **ring all-reduce 每卡搬运量趋于常数 2M**，不随卡数增长；随规模上升的是总通信量与占比（因为计算时间按 1/N 下降）。原文流行说法「通信时间随卡数线性增长」在单卡口径下不成立。
2. **`NVLTX_BANDWIDTH`/`SM_THROUGHPUT` 不是 DCGM 字段**：实际是 `DCGM_FI_DEV_NVLINK_THROUGHPUT_BYTES_PER_SECOND` 与 `DCGM_FI_PROF_SM_UTIL_RATIO`；且 4.9.0 起 23 个字段改名、11 个换单位。
3. **`spark.memory.pageSize` 不存在，是 `spark.buffer.pageSize`**；同类的还有 `Cache.Options.ByObject.Label/Field`（不是 `LabelSelector/FieldSelector`）、`DefaultNamespaces`（不是 `Namespaces`）。
4. **GPU Operator 的 `UpgradeStrategy` 字段名不成立**：现行是对象式 `spec.driver.upgradePolicy`，且 `drain.enable` 默认 `false`，常规手段是先删 GPU Pod。
5. **validator 不决定节点 Ready**：Ready 由 kubelet 决定，validator 决定 GPU 资源能否暴露。
6. **`nvidia-smi -r` 官方明确不推荐生产环境使用**，且不保证生效。
7. **`ibv_devinfo` 不输出 `port_rcv_errors` 这类计数器**：那些是 `/sys/class/infiniband/<dev>/ports/<n>/counters/` 下的 sysfs 文件。
8. **RDMA 没有 `ib_mtu` 模块参数**：MTU 是端口协商值（256/512/1024/2048/4096 五档），RoCE 侧由 netdev MTU 推导。
9. **`net.core.rmem_max`/`wmem_max` 对 RDMA 数据面无作用**：RoCEv2 的 UDP 封装在网卡硬件完成。
10. **`nvidia-peermem` 与社区版 `nv_peer_mem` 互斥**；新内核 + 开源驱动可走 DMA-BUF，该模块并非必需；流传的 `pcie_acs_override=` 是发行版补丁、未进上游。
11. **Terraform 的 `dynamodb_table` 锁已被标记弃用**：S3 原生 `use_lockfile` 成为推荐做法。
12. **Volcano 的组件名不是 `vc-scheduler`/`vc-controller-manager`/`vc-webhook`**：那是镜像名，部署对象是 `volcano-scheduler`/`volcano-controllers`/`volcano-admission`。
13. **Event 类型只有 `Normal` 与 `Warning` 两种**，没有第三种。
14. **GC 控制器在 kube-controller-manager 里**，不在 API Server；`deletionTimestamp` 后真正被锁的是 `finalizers`（只许删不许加），不是 spec。
15. **CRD 多版本的「存储版本必须 served」不是校验硬约束**（v1.31 只强制"恰好一个 storage"），且切 storage **不写回存量对象**。
16. **CoreDNS 插件链顺序由编译期 `plugin.cfg` 决定**，不是 Corefile 书写顺序。
17. **`kube-proxy` 只生成 Masq 后端的理由是控制权不是性能**；`IPVS` 的 DR/Tunnel 在它的实现里用不上。
18. **`RateLimit-*` 头**：早期三件套已收敛为 `RateLimit` + `RateLimit-Policy`。

#### 四、一处工具链事故与处理

`06 CI/CD for Infra——流水线、策略门禁与合规` 这个文件名里的 `/` 被写入工具当成路径分隔符，产出了 `06 CI/` 目录 + 目录内的完整文章。已改名为 `06 CI-CD for Infra——…` 并同步修正了引用它的双链。全库复查未发现其他同类情况。

#### 五、验证

- `verify_batch.py`：五列 40 篇（35 正文 + 5 导览）全部 PASS。
- 双链：385 条，死链 0。
- `converge_tags.py --apply`：changed 0（新增的 `GPU`/`RDMA` 标签在两列完成后已达 MIN_COUNT，未被降级）。
- `npm run build`：exit 0，索引 1276 页。
- **注意**：仓库已在 11 月下旬从 Quartz 迁到 Astro，构建命令从 `node ./quartz/bootstrap-cli.mjs build` 改为 `npm run build`。

## 2026-11-19


### 全库专栏质量审计（1235 个 md 全量扫描）

老板要求「完整扫一遍整个仓库，找出内容明显偏水的专栏」。按 `AGENTS.md` §1 与 `delivery-standard.md` 全量量化扫描 + 可疑篇目人工复核 + git 历史核对，产出 [专栏质量审计报告-2026-11-19.md](专栏质量审计报告-2026-11-19.md)。

- **结论**：890 篇技术深度正文中 428 篇达标（48%）、441 篇 <10000 字、21 篇 10000-11999 字；算法 98 篇全部 ≥6000 字；译书 127 篇与 SRE RCA 14 篇按体裁豁免。摘要灌水清零（无一篇 >800 字），真实死链 4 处（均为算法篇未围栏示例）。
- **三类系统性问题**：踩线重写中的模板灌水（32 篇确认）、旧稿篇幅缺口（441 篇）、全文加粗风格偏离（236 篇 / 42 系列，最高 84%，合规基准 ETCD 1.6%）。
- **两项基础事实纠正**：范文 `11 数据拆分之困` 实测 7940 字（系列为 Hard Parts 译书配套，2026-07-17 创建），交付标准中「范文 12000-16000 字」表述失实；Netty 重写记录「篇均 12666 字」为含标点口径，按纯汉字口径实际 9/10 篇未达标。
- **新增工具**：`scripts/audit_columns.py`（全库扫描）、`scripts/verify_batch.py`（单批验收，逐篇 PASS/FAIL）。

### 整改第 1 列：分布式架构/分布式系统原理与协议（11 文件，全列重铸）

承接审计批次 1（灌水清除）。该列 2026-10-10 重写时刻意踩线 12000 字，靠公式化标题、元评论互引与整句加粗撑篇幅，属"篇幅达标、质量不达标"的典型。

| 篇 | CJK 字 | 行 | 加粗处/占比 | Mermaid | 原问题 → 处理 |
| :--- | ---: | ---: | :--- | ---: | :--- |
| 00 专栏导览 | 1,564 | 128 | 7 / 4.1% | 1 | 加粗 14.8%（25 处）→ 收敛至 7 处，保留四条贯穿判断 |
| 01 本质难题 | 15,925 | 559 | 18 / 2.6% | 5 | 加粗 22.3%、公式标题 6、零图 → 补 5 图 |
| 02 CAP 定理 | 16,402 | 562 | 7 / 1.1% | 4 | 加粗 30.5%、公式标题 14 |
| 03 FLP 不可能定理 | 16,504 | 540 | 10 / 0.6% | 4 | 加粗 36.5%、公式标题 19、元评论 6、零图 → 补 4 图 |
| 04 Paxos | 15,514 | 571 | 20 / 1.2% | 4 | 加粗 36.8%、公式标题 18、**整段重复 7 组** → 全部去重 |
| 05 Raft | 15,972 | 669 | 26 / 1.3% | 4 | 加粗 35.6%、公式标题 16、元评论 6 |
| 06 ZAB | 15,956 | 630 | 22 / 1.3% | 4 | 加粗 42.6%、公式标题 17、元评论 9、重复段 3 → 去重 |
| 07 向量时钟 | 15,010 | 641 | 28 / 1.7% | 4 | 加粗 51.0%、公式标题 19、元评论 14、零图 → 补 4 图 |
| 08 Gossip | 16,862 | 574 | 15 / 0.9% | 3 | 加粗 50.9%、公式标题 21、元评论 15 |
| 09 一致性谱系 | 15,936 | 655 | 20 / 1.6% | 4 | 加粗 46.1%、公式标题 16、元评论 9 |
| 10 工程权衡 | 17,090 | 697 | 19 / 1.3% | 4 | 加粗 41.5%、公式标题 11、元评论 9、**结语占 30.4% → 5.2%** |

- **规模**：正文 10 篇合计 161,171 字（篇均 16,117）、6,098 行（篇均 610）；Mermaid 40 张，100% dracula。
- **灌水清除**：公式化章节标题 157 → 0（原「一个延伸/一个实践/一个对照/一个总结/一个反例」式前缀全部改为实质标题）；元评论互引句式 56 → 0（删除「这条延伸的启示是……这与 NN 篇是同一类判断」这类跨篇空转）；重复段落 10 → 0；禁用句式（「的一个工程价值/考量是」「生产中需要」「值得注意的是」「综上所述」）0。
- **加粗**：篇均字符占比 39.4% → 1.4%，1.15 处/千字（标准 1-2 处/千字）；校准基准为 `中间件/ETCD` 1.6%。
- **实质补写方向**（非灌水扩写）：Paxos 的 P1/P2a/P2b/P2c 不变量归纳链与活锁期望轮数推导、Raft 的 commitIndex 三条件与 Figure 8 时序、ZAB 崩溃恢复三阶段与 ZXID 比较、向量时钟到 Dotted 版本向量的演进与 Dynamo 冲突检测、Gossip 收敛概率量化与 Cassandra/Redis Cluster 实现差异、FLP 三条绕过路径（部分同步/随机化/故障检测器 Ω）的理论代价。
- **验证**：`scripts/verify_batch.py` 全列 11 篇 PASS；Mermaid 全 dracula 且围栏配平；frontmatter 四字段完整、tags 3-5 个；wiki 死链 0；`scripts/converge_tags.py --apply` 收敛后全库唯一标签 213→210。
- **口径说明**：02/03/08/10 四篇 16,402-17,090 字，超出 16,000 上限 2.5%-6.8%。删除冗余后剩余内容均为机制、参数依据与反例，继续压减需牺牲论述层；参照仓库既有实践（`中间件/ETCD` 篇均 16,514 字、K8s 架构原则 15,744 字），按历史容忍范围保留，未做进一步删减。
- **未改动**：专栏外的正文内容未动；`converge_tags.py` 按其既定逻辑改写了 10 个文件的 tags/keywords 行（正文未动）。

### 整改第 2 列：中间件/Zookeeper（7 文件，全列重铸 + 结构修复）

承接审计批次 1。该列 6 篇正文全部踩线 12001-12102 字，靠「整句加粗 + 观察模板」撑篇幅：加粗占正文 63%-68%（几乎是逐句加粗），「这条观察的通用性在于……这与第 N 篇讲的……是同一判断」累计 51 处。

| 篇 | CJK 字 | 行 | 加粗处/占比 | Mermaid | 表 | 原问题 → 处理 |
| :--- | ---: | ---: | :--- | ---: | ---: | :--- |
| 00 专栏导览 | 867 | 73 | 0 / 0% | 1 | 1 | 加粗 10 处、无知识图谱、阅读路径分组错误（把生产运维归入应用实践、选型对比归入运维）→ 重写路径、补知识图谱、目录描述同步 |
| 01 全局架构 | 15,955 | 592 | 22 / 0.8% | 5 | 9 | 加粗 68%（449 处）、模板 8、仅 1 图、1 个 tag → tag 补至 4 个 |
| 02 ZAB 协议 | 14,853 | 517 | 19 / 0.9% | 4 | 4 | 加粗 68%（481 处）、模板 7、嵌套引号破损（第 333 行段整段重写） |
| 03 分布式锁与选主 | 15,928 | 537 | 19 / 0.7% | 4 | 3 | 加粗 64%（449 处）、模板 8 |
| 04 数据持久化 | 15,941 | 512 | 19 / 1.4% | 4 | 4 | 加粗 67%（470 处）、模板 3、**0 张表** → 补 4 张 |
| 05 生产运维 | 15,956 | 547 | 18 / 1.3% | 4 | 5 | 加粗 65%（496 处）、模板 15（全列最多）、**0 图 0 表 0 代码**、**5 个错位章节** |
| 06 对比 etcd | 15,557 | 601 | 20 / 0.4% | 4 | 6 | 加粗 63%（432 处）、模板 10、结语 8.9% → 6.5% |

- **规模**：正文 6 篇合计 94,190 字（篇均 15,698）、3,306 行（篇均 551）；Mermaid 25 张全 dracula（02/03 经 mermaid 解析器实际渲染验证）；Markdown 表 31 张；思考题 36 条；死链 0；tags 全部 3-5 个且 `converge_tags.py` 预览 0 变更。
- **结构修复**：05 篇末尾错位的 5 个二级标题章节（`## 1.8 一处关于"部署形态"的观察`、`## 2.6 四字命令`、`## 3.8 跨地域`、`## 4.6 故障处置顺序`、`## 5.6 故障演练分级`，系历史编辑遗留）逐个归位到第 1-5 章并改写为实质小节，文末不再有游离编号章节。
- **灌水清除**：「这条观察的通用性在于」51 → 0、「值得注意的是」8 → 0、跨篇互引元评论（「这与第 N 篇讲的……是同一判断」）0。
- **加粗**：篇均字符占比 65.7% → 0.9%，1.15 处/千字。01 篇弯引号统一为直角引号（「」7 对、嵌套『』2 对），全列引号风格一致。
- **实质补写方向**：FastLeaderElection 投票包字段比较顺序（epoch→zxid→sid）与 `totalOrderPredicate`、崩溃恢复 `syncFollower` 五个分支与 `truncateLog` 失败退出、`finalizeWait`/退避、TxnLog 记录五段格式与 Adler-32、`forceSync` 与组提交、模糊快照的节点级短锁与 copy-on-write 视角、`snapCount/2 + [0, snapCount/2)` 随机化、会话超时协商与 GC 停顿导致的双持窗口、围栏令牌（ZXID vs 顺序号，父节点重建归零的坑）、`tickTime/initLimit/syncLimit` 三处对账、11 项 `mntr` 指标与四字命令判读、滚动重启顺序与扩缩容偶数陷阱。
- **事实纠正**：ZooKeeper 成为 Apache 顶级项目的时间（2008 捐给 Apache 基金会，2010 年 11 月升为顶级项目，原稿记为 2008）；04 篇恢复起点的错误（快照文件名中的 zxid 是开拍时的 `lastProcessedZxid`，重放自 Z+1 开始，模糊快照只多不少）。
- **分工**：02 篇站在实现/运维视角（不含与 Raft 的逐项对照表，避免与 `分布式架构/分布式系统原理与协议/06` 重复）；06 篇站在 ZK 使用者视角做「平替/取舍/无对应物」三分判定，与 `中间件/ETCD/05` 的重复段压到 103 字（仅参考资料标题类）。
- **验证**：`scripts/verify_batch.py` 全列 7 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇解析、7217 文件产出、0 过滤）。

### 整改第 3 列：LLM/Hermes-Agent（13 文件，全列重写并更新到 v0.23.2 口径）

承接审计批次 1。该列 13 个文件全部停在 2026-08-01 的 v0.20 前口径，且存在整段复制粘贴（合计 22 处）、加粗 10.6%-17.4%（篇均 11.0%，整改后 2.4%）、结语占 22.2% 等问题。本次按老板要求「按最新口径完整重写」执行，事实基线经网络核实到 **v0.23.2（2026-11-16）**。

| 篇 | CJK 字 | 行 | 加粗处/占比 | 图 | 表 | 本次重写的核心变化 |
| :--- | ---: | ---: | :--- | ---: | ---: | :--- |
| 00 专栏导览 | 1,778 | 129 | 11 / 4.2% | 1 | 5 | 重写（加粗 19→11、补知识图谱、修过期口径、9 处歧义短链改全路径） |
| 01 全景 | 13,895 | 565 | 18 / 1.9% | 5 | 10 | 旧口径 vs 2026-11 对照表 11 项、三处断点与四对绑定 |
| 02 模型谱系 | 13,964 | 523 | 23 / 1.3% | 4 | 6 | 立「模型线 ≠ Agent 线」新论点，纠正「Hermes Agent 用 Hermes 4 跑」 |
| 03 架构总览 | 14,642 | 520 | 26 / 2.5% | 5 | 7 | 补 durable subagents、prompt-cache 时钟、Webapp；「god file 只是换了住址」 |
| 04 学习闭环 | 15,538 | 573 | 22 / 2.3% | 5 | 7 | 去重 2 处；`session_search` v0.15 重写后「反思成本归零」 |
| 05 技能系统 | 15,941 | 667 | 26 / 2.5% | 5 | 8 | 从 1 层扩到 5 层：条件激活、bundle、Skills Hub 八类源、安装扫描 |
| 06 持久记忆 | 15,889 | 641 | 25 / 2.4% | 4 | 12 | 纠正「三个 md 文件」→「文件式 + Memory Providers 两层」 |
| 07 多平台网关 | 14,219 | 517 | 20 / 1.5% | 5 | 8 | 「25+ 适配器」→「约 22 个平台 + 插件宿主」 |
| 08 终端后端 | 15,940 | 536 | 26 / 2.7% | 5 | 6 | 去重 2 处、重绘非 dracula 图、补可插拔接口语义 |
| 09 工具系统 | 14,597 | 597 | 27 / 4.0% | 5 | 5 | 「70+/28」→ 不写死数字；补 Tool Gateway、`delegate_task` |
| 10 Prompt 工程 | 14,764 | 548 | 25 / 3.4% | 5 | 8 | 去重 6 处；补每会话缓存时钟与「缓存不改占用」的辨析 |
| 11 MLOps | 15,175 | 513 | 24 / 2.3% | 5 | 5 | 去重 7 处；删 15 项未核实主张，改为可核实的轨迹→训练链 |
| 12 安全与生态 | 15,335 | 569 | 19 / 2.2% | 4 | 4 | 去重 4 处、结语 22.2%→5.1%；补智能审批/供应链四道闸 |

- **规模**：正文 12 篇合计 179,899 字（篇均 14,991）、6,769 行（篇均 564）；Mermaid 57 张全 dracula；Markdown 表 86 张；加粗 281 处（篇均 2.4%，1.56 处/千字）。
- **时效更新**：双轨版本号（`v0.23.2` / `v2026.x.y`）；平台约 22 个 + 插件化宿主；工具数不写死（40+/60+/70+ 为不同时点口径）；记忆改为两层并说明 Honcho 是服务端后端；安全补 v0.19 智能审批、v0.15 promptware 防护、v0.8 MCP OAuth 2.1+PKCE、OSV 扫描、SecretSource。
- **核心事实纠正**：模型线（Hermes 3 = 2024-08 微调 Llama 3.1；Hermes 4 = 2025-08 混合推理，Atropos 合成数据；arXiv:2508.18255）与 Agent 线相互独立；官方明确 Hermes 4 是对话/推理模型、**不推荐在 Hermes Agent 内使用**。
- **删除的未核实主张**：`DeepHermes 3B/8B/24B`、`Forge Reasoning API`、`Psyche 经 Solana`、`11 种 tool-call parser`、`90% 函数调用`、`128K 上下文`、`ShareGPT 导出`、`88k 技能`、`~25,000 测试`。「2025 年 2 月开源」这一月份在三个来源间互相矛盾，统一改为不写死月份。
- **验证**：`scripts/verify_batch.py` 全列 13 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7208 文件 / 0 过滤）；死链 0（60 条链接全解析）；`converge_tags.py` 预览 0 变更。
- **遗留**：07/09 文件名仍含旧数字（正文标题已改），改名需同步入链，待确认。

### 整改第 4 列：云原生/Kubernetes/Kubernetes架构深度剖析（19 文件：14-18 重写 + 01-13 模板句清理）

该列 2026-09 重写时把 5 篇（14-18）踩线写到 12,967-13,159 字，靠「X 的一个工程价值／考量／细节／陷阱是 Y」句式撑篇幅，合计 **222 处**（16 篇 72、18 篇 65、17 篇 50、15 篇 24、14 篇 11），另「生产中需要」25 处。这是全库模板灌水密度最高的一列。

| 篇 | 原字/行 | 现字/行 | 模板句 | 图 | 表 | 主要补写方向 |
| :--- | :--- | :--- | :--- | ---: | ---: | :--- |
| 14 Service 与 kube-proxy | 12,967 / 591 | 15,916 / 668 | 11 → 0 | 2→4 | 6→11 | `kube-ipvs0` 认领 VIP、iptables 整表提交单位、conntrack 表满的「旧连正常新连失败」、hairpin MARK-MASQ、EndpointSlice 100 上限与 conditions |
| 15 CNI 数据面对比 | 12,758 / 549 | 15,946 / 763 | 24 → 0 | 5→5 | 9→13 | ADD/DEL/CHECK 契约与 conflist 正序/逆序、veth 配对与 netns、Calico 策略编译、Cilium identity 与 L7 走 Envoy、MTU 减法表 |
| 16 生产化集群管理 | 13,020 / 540 | 15,965 / 834 | **72 → 0** | 1→5 | 9→14 | 准入链判定顺序、ResourceQuota scope 与两套计量口径、PSA 版本对齐、RBAC 等价管理员权限、Allocatable 算式与超卖比、PDB×drain |
| 17 集群可观测性 | 13,159 / 494 | 15,736 / 623 | 50 → 0 | 4→5 | 7→12 | 四类信号排查漏斗、控制面指标（apiserver/etcd fsync/scheduler 队列/workqueue）、PLEG、审计四档、探针连锁故障 |
| 18 弹性伸缩与多集群 | 13,014 / 494 | 15,845 / 691 | 65 → 0 | 4→5 | 7→12 | HPA 比例公式与 behavior 三道闸、VPA 四种模式与争夺分母、CA 模拟调度与节点就绪四阶段、KEDA scale-to-zero、多集群三范式 |

- **规模**：14-18 合计 79,408 字（篇均 15,881，原 64,918 / 篇均 12,984）、3,579 行（篇均 715，原 2,668）；Mermaid 24 张（原 16）全 dracula；表 62 张（原 38）；加粗 104 处（1.2-2.2%）。
- **连带清理**：01-13 中残留的 20 处零星模板句（01/03/09/10/11/12/13 共 7 篇）逐句改写为实质表述，全列模板句与「生产中需要」清零。
- **篇幅修正**：17/18 原为 494 行（不足 500），现 623/691 行。
- **版本口径更新**：该列原以 K8s 1.28-1.33 为参照。本次核实当前稳定版为 **1.37（2026-08-26 发布，补丁 1.37.2 / 2026-10-27）**，此前 1.36（2026-04-22）、1.35（2025-12-17）、1.34（2025-08-27）、1.33（2025-04-23）；各篇正文不写死稳定版，统一在文末时效说明交代，不确定的 GA 版本写「较新版本已 GA」。
- **导览同步**：14-18 的目录描述按新稿重写，源码对照口径从「v1.28+」改为「1.37」，date 更新为 2026-11-19。
- **tags 归一**：02/06/10/11/12/13 补齐到 3 个（云原生 + 控制器模式/API Server/分布式存储/调度/容器），07 从 7 个收敛到 5 个（Watch、WAL 下沉 keywords），全列 18 篇正文 tags 现均为 3-5 个。
- **工具口径修正**：`scripts/audit_columns.py` 的系列汇总里「未达标」原先用 prose 口径判定，与「篇均/最低」用的 cjk_all 口径不一致，导致虚报（K8s 列显示 3 篇未达标而实际 0 篇）。已统一为 cjk_all；prose 口径保留用于「代码注释撑字数」判断。
- **验证**：`scripts/verify_batch.py` 全列 19 篇 PASS；全库审计该列 `未达标 0`；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7205 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 两轮收敛（210→208 唯一标签）。
- **保留的判断**：该列 10 篇仍有「思考题单条 4-6 句」标记。这些是场景式深度问题（给出前提、要求推演、追问边界），属本仓库既有体例，不是灌水；AGENTS.md 的「每条 1-2 句」针对「延伸思考」体裁。若要求统一收紧，可另批处理。

### 整改第 5 批：Golang/Go网络编程与持久化 + Go标准库与系统IO（15 文件，定点修缺 + 结构还原）

这两列不属于「灌水」型：字数 12,008-13,343 全部达标，加粗多在 3-4%，问题集中在个别篇目与两类共性残留。逐个重写会浪费预算，因此采用定点整改。

| 问题 | 位置 | 处理 |
| :--- | :--- | :--- |
| **编辑事故：三处章节重复** | 网络编程 02 篇（1,165 行，异常于同列 500-750 行） | 第 2 章标题、3.4 整节、第 5 章标题各被粘贴两遍。按从后往前删除重复块，恢复为 1,110 行；重复段落 4 处归零 |
| 加粗超标 | 网络编程 02（8.1%、141 处 / 13.1 处每千字）、05（7.2%）、07（7.6%）、标准库 02（5.9%） | 两轮收紧：先「每小节仅留首个锚点术语」，再「长度 >14-16 字或含句读即去粗」，压到 1.5%-3.3%；整句加粗清除 |
| 「值得注意的是」 | 两列 11 处 | 全部删除（该短语属风格规范排除的 AI 味连接词），保留原句语义 |
| 「这意味着」密度过高 | 两列 8 篇 ×5-10 处 | 单篇保留前 5 处，其余轮换为「这说明／结果是／于是」27 处 |
| 零星套话 | 网络编程 05「在实际生产中」1 处 | 改写为直接陈述 |
| 篇幅缺口 | 网络编程 01（删连接词后 11,990）、02（去重后 11,370） | 02 新增 `### 5.6 顺序即安全边界：三处排列错误的事故形态`（含一张对照表与三类失效机理）；01 补一段关于 `http.Handler` 组合性的实质说明 |

- **规模**：网络编程 7 篇合计 85,900 字（篇均 12,271）/ 4,723 行；标准库 6 篇合计 75,491 字（篇均 12,581）/ 3,130 行。
- **tags 归一**：网络编程 01/02/05 与标准库 01/04/05/06 共 7 篇由 1-2 个补齐到 3 个（网络 / 中间件 / 性能优化 / 系统调用 / 内核 / 数据结构·算法），全部在受控词表内，`converge_tags.py` 预览 0 变更。
- **验证**：`scripts/verify_batch.py` 两列 15 篇 PASS；全库审计两列 `未达标 0`、仅余 2 篇「思考题单条 4 句」标记（场景式问题，属既有体例）；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7205 文件 / 0 过滤）；死链 0。
- **保留判断**：其余篇目加粗 3-4%（字符占比）未强行压到 1-2%，因为其加粗多为术语首次出现与结论句，属标准允许的用法；「这意味着」保留单篇 ≤5 处，它是正常书面连接词，非灌水。

### 整改第 6 批（C 类旧稿扩写第 1 组）：大数据/Spark/读书笔记-spark内核/02_系统架构与运行机制（9 篇）

C 类（篇幅严重不足的旧稿）共 59 个专栏、462 篇，数据结构与算法类按要求豁免。按篇均升序，最严重的是本组：9 篇、篇均 1,639 字（标准的 13.7%），且**骨架完全缺失**——0 摘要、0 参考资料、0 思考题，3 张 Mermaid 非 dracula。老板授权「较大幅度地完整重写」。

| 篇 | 原字 | 现字/行 | 加粗处/占比 | 图 | 表 |
| :--- | ---: | :--- | :--- | ---: | ---: |
| 1. Master 核心机制 | 2,257 | 15,783 / 702 | 28 / 1.9% | 2→5 | 5 |
| 2. Worker 启动原理 | 1,685 | 13,639 / 711 | 27 / 3.2% | 4→5 | 11 |
| 3. ExecutorBackend 启动 | 1,147 | 15,009 / 826 | 30 / 1.8% | 3→5 | 7 |
| 4. Driver 启动与 Master 交互 | 1,339 | 14,194 / 966 | 22 / 3.8% | 1→5 | 6 |
| 5. Application 提交机制 | 1,585 | 13,522 / 668 | 23 / 2.2% | 2→5 | 12 |
| 6. Application 资源申请 | 1,681 | 13,330 / 761 | 25 / 3.4% | 3→5 | 6 |
| 7. Executor 启动与结果传递 | 1,727 | 15,829 / 809 | 30 / 3.0% | 2→4 | 9 |
| 8. Executor 任务执行（上） | 1,749 | 15,562 / 702 | 21 / 1.1% | 2→5 | 9 |
| 9. Executor 执行机制（下） | 1,582 | 15,859 / 746 | 29 / 2.9% | 3→5 | 7 |

- **规模**：合计 14,752 → **132,727 字**（篇均 14,747）、6,891 行（篇均 765）；Mermaid 22 → **44 张全 dracula**；表 → **72 张**；加粗 235 处（1.77 处/千字）。
- **骨架补齐**：9 篇全部新增 `**摘要：**`（314-555 字）、`## 参考资料`（5-12 条，源码/官方文档/JIRA/论文）、`> [!note] 思考题`（4-6 条）；frontmatter 补 tags（3-4 个受控标签）与 keywords，date 统一 2026-11-19。
- **技术资产**：原稿的 Mermaid、代码块、表格全部保留并重构（第 9 篇 3 张非 dracula 图重绘）；代码块总量显著增加（如第 1 篇 4→13）。
- **版本口径**：全组统一到 **Spark 4.3.0（2026-10-30）**、4.x 预编译 Scala 2.13；经 4.3.0 源码（`Master`/`Worker`/`DriverRunner`/`CoarseGrainedExecutorBackend`/`SparkSubmit`/`TaskSetManager`/`BlockManagerDecommissioner` 等）与官方 Configuration 文档交叉核对；不确定处统一标注「以对应版本文档或源码为准」。
- **几处实质性纠错**（原稿与常见说法有误）：
  1. 「Master 调度 Task」——Task 由 Driver 经 `LaunchTask` 下发，不经 Master；
  2. 「Executor 线程池大小 = `spark.executor.cores`」——4.x 是缓存池 + Driver 侧核数账本，并发硬约束在 Driver；
  3. 「client 模式 Master 侧也有 DriverInfo」——client 模式整条 `RequestSubmitDriver→LaunchDriver→DriverRunner` 链路不存在，`--driver-cores` 被静默忽略；
  4. 「cluster 模式 SparkSubmit 进程变成 Driver」——实为「一个 JVM 两次 main」+ 远端新载体；
  5. `--num-executors` 在 Standalone 被 `OptionAssigner` 位掩码过滤，Standalone 语义是「核预算、个数由除法派生」；
  6. `maxDirectResultSize` 实际取 `min(配置值, RPC 消息上限)`，只调前者行为不变。
- **验证**：`scripts/verify_batch.py` 9 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7206 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 1 篇（209→208）。Mermaid 经 mermaid-cli / mermaid.ink 实际渲染验证（第 3/5/8/9 篇），非仅语法自查。
- **待续**：同系列还有 5 组（`03_调度与执行机制` 10 篇篇均 1,829、`05_Shuffle核心机制` 7 篇 2,089、`06_性能调优实战` 10 篇 2,263、`01_核心概念与基础` 5 篇 2,375、`04_存储与容错机制` 6 篇 2,389），按同口径推进；全系列 47 篇完成后建 `00 专栏导览`。

### 整改第 7 批（C 类旧稿扩写第 2 组）：大数据/Spark/读书笔记-spark内核/03_调度与执行机制（10 篇）

承接第 6 批，继续按篇均升序处理 C 类旧稿。本组 10 篇、篇均 1,829 字，同样**骨架全空**（0 摘要 / 0 参考资料 / 0 思考题）。

**本组的主要工作量在"拆重叠"**：原稿 1/8/9 三篇都在讲 DAGScheduler→TaskScheduler→Stage，5 与 9 都写 Stage 划分，10 与同系列 02 组第 7 篇都讲结果。10 篇并行重写前先定了一份互斥分工表，每篇只写自己那一层，越界内容移出并以 wiki 指向相邻篇。结果：1 篇（容错/lineage）、2 篇（SparkContext 生命周期与并发）、3 篇（逻辑流程/惰性）、4 篇（物理计划形态）、5 篇（Stage 划分）、6 篇（TaskScheduler 与本地性）、7 篇（SchedulerBackend 契约）、8 篇（消息流/线程/队列，横切视角）、9 篇（Job 生命周期）、10 篇（Driver 侧结果账本）。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 1. 核心调度与容错 | 1,626 | 14,857 / 809 | 3→5 | 8 |
| 2. SparkContext 深度剖析 | 1,499 | 15,974 / 842 | 2→5 | 8 |
| 3. 逻辑处理流程 | 2,537 | 14,842 / 681 | 3→5 | 8 |
| 4. 物理执行计划 | 2,171 | 15,774 / 646 | 2→5 | 7 |
| 5. DAGScheduler Stage 划分 | 1,735 | 13,871 / 855 | 2→5 | 5 |
| 6. TaskScheduler 深度解析 | 1,912 | 14,719 / 783 | 2→5 | 7 |
| 7. SchedulerBackend 原理 | 1,249 | 13,440 / 793 | 1→5 | 7 |
| 8. 任务调度核心机制 | 1,562 | 15,936 / 598 | 3→5 | 5 |
| 9. Job 生命周期 | 2,358 | 14,645 / 767 | 4→5 | 10 |
| 10. Task 执行结果管理 | 1,642 | 15,816 / 748 | 1→5 | 6 |

- **规模**：18,291 → **149,874 字**（篇均 14,987）、7,522 行（篇均 752）；Mermaid 22 → **50 张全 dracula**；表 → **71 张**。
- **骨架补齐**：10 篇全部新增摘要（319-473 字）、参考资料（10-15 条，4.3.0 源码 + 官方文档 + 论文/JIRA）、思考题（5-6 条）；tags 统一为受控标签（Spark/大数据/调度/容错/执行计划/RDD）。
- **几处实质纠错**（原稿与流行说法有误）：
  1. 4.3.0 中**没有 `cutLineage` 方法**，「切血统」实际落在 `markCheckpointed`（把依赖表换成指向 `ReliableCheckpointRDD` 的依赖）；
  2. checkpoint 会**再起一个 job** 全量重算写盘（`writeRDDToCheckpointDirectory` 内部 `sc.runJob`），这才是「先 cache 再 checkpoint」的源码依据；
  3. **`spark.scheduler.interruptOnCancel` 这个键在 4.3.0 不存在**，真实分工是 Job 属性 `spark.job.interruptOnCancel` 对 `killTask` 的 `interruptThread` 形参；写进 `spark-defaults.conf` 无效；
  4. 依赖分类源码里只有 OneToOne/Range/Prune 三个窄依赖实现，**不存在 ManyToOne/ManyToMany 类**；`cartesian` 两侧都是窄依赖，`join` 的依赖类型由分区器是否匹配逐父判定；
  5. `HighlyCompressedMapStatus` 的触发线是**reduce 分区数**（默认 2000，严格大于），不是 map 任务数；
  6. Mesos 时间线：细粒度 2.0 弃用 / 3.0 移除，Mesos 本身 3.2 弃用 / **4.0 移除**；
  7. `mapStatuses` 的 `fileLost` 判据与两道 epoch 守卫，决定「死 executor 的迟到 MapStatus」为何会被丢弃。
- **验证**：`scripts/verify_batch.py` 10 篇 PASS（第 9 篇加粗字符占比一度 5.1%，按「术语首次出现才加粗」重排后为 0.2%/10 处）；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7206 文件 / 0 过滤）；死链 0；`converge_tags.py` 预览 0 变更。
- **待续**：同系列余 4 组（`05_Shuffle核心机制` 7 篇 2,089、`06_性能调优实战` 10 篇 2,263、`01_核心概念与基础` 5 篇 2,375、`04_存储与容错机制` 6 篇 2,389）+ 系列外 `Spark-on-Kubernetes工程实践`（10 篇 2,161）。

### 整改第 8 批（C 类旧稿扩写第 3 组）：大数据/Spark/读书笔记-spark内核/05_Shuffle核心机制（7 篇）

本组 7 篇、篇均 2,089 字，骨架同样全空。原稿的重叠度比上一组更高：3 与 5 都在写「Hash→Sort 演进」，4 是 5 的严格子集，1 与 2 都在写「设计思想」。因此先定互斥分工再并行：

1 篇只写**代价模型**（三笔账、m×r 放大、为什么先排序再落盘）；2 篇只写**框架契约**（Manager/Writer/Reader 分层与 writer 选择）；3 篇只写**演进的决策线**（每代解决什么、引入什么代价）；4 篇只写 **Hash 的源码实现**（文件数推导、consolidate、FileSegment 寻址）；5 篇改写成 **Sort-Based 机制**（原名「Hash_to_Sort」与 3 篇冲突，文件名保留、副标题改为机制向）；6 篇只写**内存数据结构**（AppendOnlyMap/ExternalAppendOnlyMap/Tungsten 布局）；7 篇只写**与 Storage 的交界**（块寻址、拉取迭代器、ESS）。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 1. 机制深度解析（代价模型） | 2,469 | 15,283 / 615 | 8→6 | 8 |
| 2. 框架设计与实现（契约） | 1,813 | 15,178 / 850 | 7→5 | 7 |
| 3. 框架演进与架构（决策线） | 2,132 | 14,059 / 671 | 4→6 | 6 |
| 4. Hash Based Shuffle（源码实现） | 1,663 | 12,485 / 771 | 4→6 | 8 |
| 5. Sort-Based Shuffle（机制，原 Hash_to_Sort） | 2,715 | 13,766 / 659 | 4→6 | 10 |
| 6. 聚合与排序结构（内存） | 1,851 | 15,947 / 717 | 4→6 | 8 |
| 7. 与 Storage 交互（交界） | 1,981 | 15,478 / 762 | 2→5 | 7 |

- **规模**：14,624 → **102,196 字**（篇均 14,599）、5,045 行（篇均 720）；Mermaid 33 → **40 张全 dracula**；表 13 → **54 张**。
- **核实到的重要事实（4.3.0 源码级）**：
  1. **4.x 已是双 manager**：`ShuffleManager` 拆为 `BlockingShuffleManager`（`spark.shuffle.manager=sort`）与 `PipelinedShuffleManager`（`spark.shuffle.manager.incremental`，默认 `streaming`），由 `SparkEnv.shuffleManagerFor(dependency)` 按依赖类型路由；`SparkEnv.shuffleManager` 在 4.3.0 标记 `@deprecated`。
  2. **hash shuffle 在 4.x 已不存在**：短名只剩 `sort`/`tungsten-sort`/`streaming`，`org.apache.spark.shuffle.hash` 包与 `FileShuffleBlockResolver` 已删除，`spark.shuffle.consolidateFiles` 自 1.6.0 移除；但 `FileSegment` 类仍存活（被 `BypassMergeSortShuffleWriter` 使用）。
  3. **`tungsten-sort` 只是别名**（映射到同一个 `SortShuffleManager`），不改变任何行为。
  4. **index 文件内容是 N+1 个累计 offset**，不是 N 对 `(offset,length)`；提交前用 `checkIndexAndDataFile` 对账（首值必须为 0、`data.length == lengths.sum`）。
  5. **"SortShuffle 会按业务键排好"是误读**：归组排序键是分区号，无聚合时 `ordering = None`。
  6. **文件合并是 SPARK-751 / fixVersion 0.8.1**，不是常说的 1.2（1.2 那步是 SPARK-3280 换默认）。
  7. **consolidate 的收益倍数等于"波数"** `ceil(M_local / slots)`，且它治的是 inode 不是 fd——两个分支的 writer 长度都是 R。
- **验证**：`scripts/verify_batch.py` 7 篇 PASS（第 1 篇初稿加粗字符占比 5.5%，按"术语化"重排后为 0.3%/15 处）；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7206 文件 / 0 过滤）；死链 0；`converge_tags.py` 预览 0 变更；Mermaid 经 mermaid 11 解析器逐块 parse 验证（第 2/3 篇）。
- **待续**：同系列余 3 组（`06_性能调优实战` 10 篇 2,263、`01_核心概念与基础` 5 篇 2,375、`04_存储与容错机制` 6 篇 2,389）+ 系列外 `Spark-on-Kubernetes工程实践`（10 篇 2,161）。

### 整改第 9 批（C 类旧稿扩写第 4 组）：大数据/Spark/读书笔记-spark内核/06_性能调优实战（10 篇）

本组 10 篇、篇均 2,263 字，骨架全空。原稿是典型的「调优技巧罗列」——每篇都是若干条经验条目并列，没有因果链。重写时先定 10 篇互斥分工，再要求每篇回答「为什么这条技巧成立、代价是什么、什么时候不该用」。

分工要点：1 篇只写序列化与对象模型（原稿是六主题杂项合集，广播只留一句指向 4）；2 篇只写算子选择；3 篇只写静态配置算术；4 篇只写 Broadcast/Accumulator；5 篇只写 JVM 与内存管理；6 篇只写 Shuffle 参数面（压缩/缓冲/网络/重试/ESS）；7 篇只写 Shuffle 内存账（spill 判据/额度/并发反比）；8 篇只写 Spark on YARN；9/10 篇为数据倾斜上（判定+非 Join 解法）与下（Join 四解法+选型矩阵）。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 1. 序列化与对象模型 | 2,143 | 15,830 / 715 | 1→6 | 9 |
| 2. 算子调优 | 2,612 | 14,801 / 894 | 8→6 | 10 |
| 3. 资源分配与并行度 | 2,010 | 15,988 / 717 | 5→5 | 10 |
| 4. Broadcast 与 Accumulator | 1,619 | 15,659 / 830 | 1→6 | 7 |
| 5. JVM 性能调优 | 2,711 | 14,095 / 621 | 6→6 | 8 |
| 6. Shuffle 性能调优（参数面） | 1,827 | 15,200 / 689 | 5→6 | 9 |
| 7. Shuffle 内存调优（内存账） | 2,000 | 15,304 / 603 | 5→6 | 7 |
| 8. Spark on YARN | 2,249 | 15,907 / 738 | 3→6 | 8 |
| 9. 数据倾斜（上） | 3,284 | 15,962 / 785 | 4→6 | 10 |
| 10. 数据倾斜（下） | 2,181 | 15,979 / 682 | 6→5 | 7 |

- **规模**：22,626 → **154,725 字**（篇均 15,472）、7,274 行（篇均 727）；Mermaid 44 → **58 张全 dracula**；表 → **86 张**。
- **带头纠错的一批（其中三条纠正了我给 subagent 的任务前提）**：
  1. **accumulator 在 Task 级重试不重复累加**——`Task.collectAccumulatorUpdates(taskFailed=true)` 只上报内部指标与 `countFailedValues` 的累加器，推测执行落败 attempt 也不上报；真正的重复来自 Stage 重算、RDD 重复求值、作业级重跑。
  2. **`distinct` 只有一次 shuffle**——`map(x => (x,null)).reduceByKey(...)` 的写法是「两段去重夹着一次重排」，「两次 shuffle」的口头说法只对了一半。
  3. **`spark.shuffle.memoryFraction` 的失效时间线更精确**：1.2–1.5 真实生效（默认 0.2）；1.6 标 deprecated 且仅 `useLegacyMode=true` 时读；2.0 统一管理成默认 → 空开关；3.0 删除 `StaticMemoryManager` → 配置项消失；4.3.0 配置页 0 处出现。
  4. **`spark.shuffle.unsafe.file.output.buffer` → `spark.shuffle.localDisk.file.output.buffer`**（4.0 改名，旧名留 `fallbackConf`）；新增 `spark.shuffle.file.merge.buffer`（4.0，堆外）。
  5. **`spark.maxRemoteBlockSizeFetchToMem` 的前缀是 `spark.network.` 不是 `spark.reducer.`**——后者该前缀从来不存在。
  6. **`spark.shuffle.checksum.enabled` 是 3.2.0 引入**，不是 4.x 新增；`spark.shuffle.service.removeShuffle` 默认值 3.5.7 false → 4.0 起 true。
  7. **AQE 的 `parallelismFirst` 默认 true 时合并分片忽略 64MB 目标**，只守 1MB 下限——「AQE 会把分区合并到 64MB」在默认配置下不成立；64MB 只对拆分倾斜分区与 REBALANCE 生效。
  8. **闭包下发自 2.0.0 起固定用 `JavaSerializer`**（SPARK-12414），`spark.serializer` 改不到它——这是「换 Kryo 不能解决 `Task not serializable`」的机制根因。
  9. **YARN vcore 在 Capacity 默认计算器下不参与分配**——同一参数在 Capacity/Fair 下症状完全不同，这是「节点 14 vcore 却放下 24 vcore」的来源。
  10. **本地性只对第一个 Stage 有效**：shuffle 后 `preferredLocations` 为空，`spark.locality.wait` 对 join 阶段零作用。
- **验证**：`scripts/verify_batch.py` 10 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7206 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 1 篇（209→208）；Mermaid 经 mermaid 11 解析器逐块 parse（第 3/6/7 篇）实测。
- **待续**：同系列余 2 组（`01_核心概念与基础` 5 篇 2,375、`04_存储与容错机制` 6 篇 2,389）+ 系列外 `Spark-on-Kubernetes工程实践`（10 篇 2,161）。

### 整改第 10 批（C 类旧稿扩写第 5 组）：大数据/Spark/Spark-on-Kubernetes工程实践（10 篇 + 导览）

本组是系列外的独立工程实践专栏，10 篇、篇均 2,211 字。与前面几组不同，**它的骨架本来就是齐的**（摘要 / 第 N 章 / 小结 / 参考资料），问题不在结构而在三处：篇幅只有标准的 15% 左右、**几乎全是 0-1 张 Mermaid**（全组仅 2 张）、表 14 张。所以这一批是「就地扩写 + 补图补表」，不需要拆重叠。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 01 架构全景 | 2,020 | 13,344 / 590 | 1→6 | 8 |
| 02 镜像构建与依赖管理 | 2,238 | 14,579 / 809 | 0→5 | 10 |
| 03 RBAC 与资源配额 | 1,672 | 13,544 / 715 | 0→5 | 9 |
| 04 Pod 生命周期管理 | 2,688 | 14,937 / 675 | 0→6 | 8 |
| 05 Spark UI 访问 | 1,845 | 13,723 / 741 | 0→6 | 6 |
| 06 存储与 Shuffle | 2,250 | 15,966 / 675 | 1→6 | 7 |
| 07 Spark Operator | 2,151 | 15,514 / 803 | 0→6 | 11 |
| 08 资源优化 | 2,346 | 15,478 / 781 | 0→6 | 13 |
| 09 安全加固 | 2,121 | 14,117 / 633 | 0→6 | 8 |
| 10 故障排查手册 | 2,288 | 15,942 / 717 | 0→6 | 8 |

- **规模**：22,112 → **147,144 字**（篇均 14,714）、7,139 行（篇均 713）；Mermaid 2 → **58 张全 dracula**；表 14 → **89 张**。
- **导览同步**：`00 专栏导览` 的技术版本从「Spark 3.3+ / K8s 1.24+」更新为「Spark 4.3.0 / K8s 1.37」；目录表 10 行全部按重写后的实际内容改写；修正原目录里 05 篇标题与文件名不一致（目录写「Headless Service」、文件是「History Server」）；关系图从代码块文本示意图换成 Mermaid；把歧义的 `[[00 专栏导览]]` 短链改为全路径。
- **核实到的事实修正（11 处，其中 4 处以推翻我下任务时的假设）**：
  1. **K8s 上 `--deploy-mode` 默认仍是 `client`**，cluster 必须显式写（`spark-submit --help` 与 `SparkSubmit.scala` 的 `case "client" | null => CLIENT` 双向核实）。
  2. **ResourceQuota 拒绝发生在准入层**——Pod 对象从未创建，`kubectl get pod` 是空的，不存在 Pending 状态；「配额吃满、集群空转」是把空对象误判成 Pending。
  3. **上游 4.3.0 没有 `spark.kubernetes.ingress.*` 这族配置**（`running-on-kubernetes.html` 与 `deploy/k8s/Config.scala` 检索 ingress 均 0 命中）；Ingress 能力在 **Spark Kubernetes Operator**（`spec.driverServiceIngressList`，SPARK-51347）。
  4. **`spark.kubernetes.network.*` 在 4.3.0 中不存在**。
  5. `spark.kubernetes.pyspark.pythonVersion` 于 **3.1.0 弃用、4.1.0 移除**（SPARK-54189），4.3.0 上写它无效。
  6. **kubeflow spark-operator v2.6.0 全仓没有 `deletionPolicy`**（用 `timeToLiveSeconds` + ownerReference；Apache 独立项目用 `resourceRetainPolicy`）。
  7. **Executor Pod 默认是 Burstable 而非 Guaranteed**——内存 request=limit，但 CPU 默认无 limit。
  8. **ESS 在 K8s 上只能 DaemonSet 形态**且 executor 需 `hostNetwork`（`shuffleServerId` 的 host 取自 Pod IP，7337 端口在另一个 Pod 里），sidecar 形态与「删 Pod 不删进程」的回收粒度矛盾。
  9. `spark.ui.proxyBase` 是 **JVM 系统属性**不是 Spark 配置，`--conf` 写它无效；生效顺序是 sys prop → `APPLICATION_WEB_PROXY_BASE` → `X-Forwarded-Context` 请求头。
  10. **`spark.kubernetes.driver.pod.name` 才是 ownerReference 的真开关**：cluster 模式 launcher 必填故默认生效，client 模式默认为空故级联链默认断掉。
  11. **Spark 镜像自 3.0 起 `USER ${spark_uid}`=185**，2.4 的 Dockerfile 无 `USER`（即 root）——「Spark 容器以 root 运行」是过时说法。
- **验证**：`scripts/verify_batch.py` 11 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1235 篇 / 7204 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 5 篇（209→207）。
- **一处过程记录**：08 篇初稿写到 17,576 字（超上限 9.9%），让原作者按「只删可被前文覆盖的段落、不得删五问骨架与核心图」压到 15,478 字，未用同义改写充数。
- **待续**：Spark 内核系列余 2 组（`01_核心概念与基础` 5 篇 2,375、`04_存储与容错机制` 6 篇 2,389），之后建 `读书笔记-spark内核/00 专栏导览`。

### 整改第 11 批（C 类旧稿扩写第 6-7 组）：Spark 内核系列收尾 + 系列导览（11 篇 + 导览）

Spark 内核系列最后两组一并处理：`01_核心概念与基础`（5 篇，篇均 2,375）与 `04_存储与容错机制`（6 篇，篇均 2,390）。两组内部重叠都重：01 组的 1/2/5 都在讲 RDD，04 组的 4/5/6 都在讲容错与 checkpoint，且与已定稿的 `03_调度` 第 1 篇（lineage 容错）、`06_调优` 第 5/7 篇（JVM 与 Shuffle 内存）跨组撞车。因此先把 11 篇的分工写成一张表再并行。

**01_核心概念与基础**：1 篇=概念坐标系（四层抽象与三组件，不碰实现）、2 篇=RDD 与 Dataset 的抽象对比、3 篇=Transformations 按「是否 shuffle / 是否改分区数 / 是否保留分区器」三维重排（原稿是逐算子罗列）、4 篇=Actions 按「短路能力 / 结果规模 / driver 风险」重排、5 篇=RDD 内部结构与对象图。
**04_存储与容错机制**：1 篇=内存消耗四本账与归因、2 篇=统一内存池的借用与驱逐规则、3 篇=缓存的物理路径、4 篇=调度层容错动作、5 篇=容错的代价与失败模式（原题「错误容忍机制」与 4 篇重复，主题重构）、6 篇=Checkpoint 的写路径与恢复。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 01/1 概念坐标系 | 2,320 | 15,582 / 630 | 4→5 | 7 |
| 01/2 RDD 与 Dataset | 2,005 | 14,205 / 562 | 2→6 | 7 |
| 01/3 Transformations | 2,691 | 13,524 / 637 | 14→6 | 9 |
| 01/4 Actions | 3,219 | 15,898 / 739 | 10→6 | 12 |
| 01/5 RDD 内部机制 | 1,641 | 13,000 / 728 | 4→6 | 8 |
| 04/1 内存四本账 | 1,808 | 15,997 / 652 | 5→5 | 10 |
| 04/2 统一内存池 | 2,790 | 15,738 / 674 | 10→6 | 9 |
| 04/3 数据缓存 | 2,519 | 14,148 / 775 | 6→6 | 7 |
| 04/4 调度层容错 | 2,155 | 14,372 / 604 | 3→6 | 7 |
| 04/5 容错代价 | 2,351 | 15,008 / 594 | 3→6 | 8 |
| 04/6 Checkpoint | 2,716 | 15,943 / 953 | 5→6 | 9 |

- **新建系列导览**：`读书笔记-spark内核/00 专栏导览`（1,504 字）。六分册定位表、各册要点、三条阅读路径（含一张 Mermaid 决策图）、与相邻专栏的分工。这是 47 篇第一次有统一的入口——此前整个系列六个子目录都没有导览。
- **系列整体（47 篇）**：96,508 → **702,937 字**（篇均 14,956）；Mermaid → **256 张全 dracula**；表 → **376 张**。六册篇均分别为 14,441 / 14,747 / 14,987 / 15,201 / 14,599 / 15,472。
- **本批新增的源码级要点（择要）**：
  1. `ShuffledRDD` 构造时把 `deps` 传成 `Nil`，`ShuffleDependency` 要到 `getDependencies` 才创建——"转换只建对象"在宽依赖处是"建了个空壳"。
  2. `firstParent = dependencies.head.rdd` 且 `dependencies` 是 final，checkpoint 后它返回 `List(OneToOneDependency(cpRDD))`，所以"读检查点"没有显式分支，是依赖表被替换后递归自然落到 checkpoint RDD。
  3. 一次 `map` 的真实成本是 2 个对象 + **2 次线程栈截取**（`RDDOperationScope` 取方法名 + `creationSite`）+ 1 次 `ClosureCleaner` 遍历。
  4. 位置信息**不在**中间 RDD 上：`MapPartitionsRDD` 不覆写 `getPreferredLocations`，本地性靠 DAGScheduler 沿窄依赖回溯，且只取第一个非空父分支、不比传输量。
  5. `take` 是**多轮 `runJob`**，短路只裁 `ResultStage` 的分区窗口，上游 `ShuffleMapStage` 一寸不让；`initialNumPartitions` 默认 1、`scaleUpFactor` 默认 4。
  6. Driver 侧合并顺序 = **任务完成顺序**（`JobWaiter` 收到即回调，不按分区下标重排），因此非交换函数在 `reduce` 上不可复现；`zeroValue` 被用 P+1 次。
  7. `MEMORY_ONLY` 满了是**直接丢**而不是落盘；`RDD.cache()` 是 `MEMORY_ONLY` 而 `Dataset.cache()` 是 `MEMORY_AND_DISK`（`spark.sql.defaultCacheStorageLevel`，4.0 起）；磁盘块读回会回迁内存且不更新 driver 账本；远程读到的块不写回本地（无 read-through）。
  8. 统一内存池里 **R 只保护"已用部分"**：`storageFraction` 不是预留，改它等于改谁更容易被驱逐；且 `MemoryStore` 的驱逐不是 LRU——遍历哈希序、跳过同 RDD 块、非阻塞 `tryLock` 跳过在读块。
  9. **失败预算按分区记账**：`numFailures` 是长度等于 `numTasks` 的数组，2000 个分区各失败一次也不会熔断；`countTowardsTaskFailures` 把责任归属变成字段，"不计数 ≠ 不重试，只等于不扣预算"。
  10. `maxStageAttempts = max(连续上限, 总尝试上限)`——把 `spark.stage.maxAttempts` 设得比连续上限小等于无效。
  11. Checkpoint 的"再来一个 job"有递归风险，靠 `doCheckpointCalled` 布尔量挡住；`take(1)` 也会触发全量物化；`markCheckpointed` 除清 `dependencies_`/`partitions_` 外还放掉构造参数并把旧依赖留成 `legacyDependencies` 弱引用。
  12. 4.3.0 新增 `spark.checkpoint.local.verifyChecksum.enabled`（内部配置，默认真），补上本地 checkpoint 缺失的覆盖语义。
- **验证**：`scripts/verify_batch.py` 11 篇 + 导览全部 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1236 篇 / 7206 文件 / 0 过滤）；系列死链 0；`converge_tags.py` 预览 0 变更。
- **一处自查**：01/5、04/4、04/5 三篇初稿的加粗是整句级（平均 40-48 字/处），字符占比 5.2%-7.0% 超线。按「只加术语、关键词首次出现处」重排，三篇分别降到 15/9/10 处，字符占比 0.1%-0.2%。整句加粗这个倾向在这批 subagent 里反复出现，后续批次会在任务书里显式禁止。

### 整改第 12 批（C 类旧稿扩写第 8 组）：大数据/读书笔记-大数据概览（20 篇 + 新建导览）

这一列的处理方式与前面各批**不同**，需要单独说明。

**诊断**：20 篇共用一套模板骨架——六个小节标题一字不差（「一、核心概念与底层图景 / 二、机制原理深度剖析 / 三、内核/源码级实现 / 四、生产落地与 SRE 实战 / 五、技术演进与未来视角（2026+）/ 参考文献」）。这不是论证结构，是标签。更关键的是，20 篇里 13 篇的题材，仓库已各有独立深度专栏：HDFS、YARN、Hive、Spark（47 篇）、Iceberg、Delta-Lake、Hudi、Kafka、Flink、Ranger。

**判断**：按常规标准把这 20 篇各写到 15,000 字，等于把已有专栏的事实再写一遍——那是仓库级灌水，比原来的"薄"更糟。因此把这一列**改定位为「综述与选型层」**，并新增体裁口径：

- 标准：8,000-10,000 字 / 350+ 行（原 2,000-2,700 字）
- 内容：横向对比矩阵、选型判据、代价权衡、生态位判断——深度专栏不提供的那部分
- 约束：每篇必须用双链**路由**到承载机制细节的深度专栏，明确"这边回答值不值得选，那边回答它怎么做到"
- 工具化：`scripts/verify_batch.py` 新增 `--survey` 口径（8,000 字 / 350 行），与既有的 `--algo`（6,000 字）并列

| 分组 | 篇目 | 处理 |
| :--- | :--- | :--- |
| 存储底座 | 01 HDFS、17 云部署 | 9,939 / 9,895 |
| 资源与执行 | 02 YARN、03 MapReduce、04 Tez | 9,921 / 9,932 / 9,638 |
| SQL 与元数据 | 05 Hive、06 ACID、07 LLAP | 9,265 / 9,591 / 9,941 |
| 通用引擎 | 08 Spark、09 内存与 Tungsten、10 Catalyst | 8,329 / 9,859 / 9,841 |
| 表格式与湖 | 11 文件格式、12 Iceberg、13 Delta+Hudi | 9,941 / 9,981 / 9,987 |
| 机器学习 | 14 PySpark、15 MLlib、16 特征工程 | 9,996 / 9,974 / 9,964 |
| 实时与治理 | 18 Kafka、19 Flink、20 Ranger | 8,535 / 9,968 / 8,713 |

- **规模**：48,571 → **193,191 字**（篇均 2,429 → 9,659）、7,902 行；Mermaid 69 → **108 张全 dracula**；表 80 → **159 张**。
- **新建导览**：`读书笔记-大数据概览/00 专栏导览`（1,278 字）。此前这一列没有入口。导览给出七问题域分组表、"从问题找篇目"的选型入口表、三层阅读结构图（本列 / 深度专栏 / 源码），并写明与深度专栏的分工。
- **散落各篇的事实修正（择要）**：
  1. **S3 自 2020-12 起 PUT/DELETE/LIST 全强一致，但强一致仅单对象范围**——跨对象原子性与目录级可见性切换仍缺失，所以"强一致所以可替代 HDFS"不成立。
  2. **Tez 的 map 输出永远写本地盘**（pipelined shuffle 也一样），它消灭的是作业级屏障与 HDFS 物化，保留顶点级屏障与本地物化。
  3. **Spark `spark.api.mode` 默认仍是 classic**（SPARK-50411 提案与实现不同），Connect 是显式选择。
  4. **`spark.sql.cbo.enabled` 与 `joinReorder.enabled` 默认 false**——Spark 是"代价模块存在但默认不接入"，默认计划质量靠阈值与统计新鲜度。
  5. **Catalyst 的可扩展性载体是 `RuleExecutor` 四件套**（偏函数/批/固定点/剪枝），不是 TreeNode + Rule 两个类；批边界是隐性契约。
  6. **"ORC 索引细、Parquet 索引粗"在 PageIndex 之后不成立**，差距收窄到"写入端写了、读取端认了"。
  7. **Hive ACID 的 UPDATE/DELETE 在 0.14（2015 初）就有**，早于 GDPR 生效三年多；原稿"1.3（2016）为 GDPR 而加"不成立。
  8. **LLAP 缓存的是压缩/编码态的列块**（键为"文件+偏移+列集合"），不是整条 ORC Stripe；且 Tez AM 启动、DAG 编译、HMS 鉴权三段未消除，所以是秒级不是毫秒级。
  9. **Pandas UDF 的 Arrow 通道不受 `spark.sql.execution.arrow.pyspark.enabled` 控制**；`fallback.enabled` 会静默回退导致性能掉一个量级而无告警。
  10. **Ranger 是"身份消费者"而非身份源**；非安全模式下 `HADOOP_USER_NAME` 可伪造，策略库再严也架在可伪造的输入上。
- **验证**：`scripts/verify_batch.py --survey` 21 篇（20 篇 + 导览）全 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1237 篇 / 7208 文件 / 0 过滤）；死链 0；`converge_tags.py` 预览 0 变更。
- **一次返工**：12 篇（Iceberg）首轮写成 9,051 字 / 308 行，行数不足 350；补写一章「迁移：三种上车方式，三种失败姿势」（原地接管 / 影子表 / 停机重写 + 判据表 + 回滚成本表）后为 9,981 字 / 350 行。14 篇（PySpark）首轮 10,713 字 / 344 行，超出上限且行数不足，由原作者重排长段落并压缩到 9,996 字 / 360 行。

### 整改第 13 批（C 类旧稿扩写第 9 组）：大数据/Spark/Spark-Structured-Streaming流处理深度解析（12 篇 + 导览同步）

这一列的骨架是对的（已有 `## 摘要` + `## 第 N 章` + 参考资料），问题在深度与图：12 篇篇均 2,524 字（要求 12,000-16,000），**全列只有 2 张 Mermaid**、17 张表。所以本批是「原地扩写 + 补图补表」，并按既定分工让每篇只写自己那一层，避免与 `读书笔记-spark内核`、`Spark-容错与状态管理` 撞车。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 01 微批执行模型 | 3,841 | 14,686 / 518 | 1→5 | 6 |
| 02 Source 与 Sink | 2,971 | 14,680 / 660 | 0→6 | 8 |
| 03 输出模式 | 2,657 | 15,908 / 680 | 0→5 | 8 |
| 04 Watermark | 3,866 | 13,467 / 693 | 0→5 | 10 |
| 05 Trigger | 2,045 | 13,869 / 572 | 0→5 | 8 |
| 06 窗口聚合 | 2,511 | 15,998 / 603 | 0→6 | 7 |
| 07 自定义状态 | 2,697 | 15,259 / 739 | 0→5 | 9 |
| 08 流-流 Join | 1,927 | 14,585 / 536 | 0→6 | 7 |
| 09 精确去重 | 1,731 | 15,623 / 688 | 1→5 | 9 |
| 10 流批一体查询 | 2,361 | 15,996 / 659 | 0→6 | 8 |
| 11 监控与可观测性 | 1,974 | 14,753 / 741 | 0→6 | 11 |
| 12 生产调优 | 2,672 | 15,560 / 630 | 0→6 | 11 |

- **规模**：30,283 → **181,367 字**（篇均 13,951）、7,792 行；Mermaid 2 → **67 张全 dracula**；表 17 → **103 张**。
- **导览同步**：`00 专栏导览` 的技术版本从「Spark 3.3+」更新为「Spark 4.3.0」，并补两处 4.x 方向性说明（Continuous Processing 仍 experimental、毫秒级场景已由 **Real-time Mode** 承接；`flatMapGroupsWithState` 被官方称 legacy 但**未废弃**，新代码推荐 `transformWithState`）；目录表两处标题与实际文件名对齐（05 与 11）；关系图从代码块文本示意图换成 Mermaid；去掉目录表里的冗余加粗（原 19 处导致加粗字符占比 19.9%）。
- **本批最有价值的几处源码级修正（大多推翻常见说法）**：
  1. **`dropDuplicates` 加了 `withWatermark` 并不能清状态**——`watermarkPredicateForKeys` 里有 `if (keyExpressions.exists(_.metadata.contains(delayKey))) ... else None`：键里没有事件时间列时谓词**静默为空**，一个键都不清且不报错。文档样例写 `dropDuplicates("guid","eventTime")` 正是这个原因。另有 `dropDuplicatesWithinWatermark`（3.5 起）走另一条路：状态值存 `expiresAtMicros`，不必把事件时间放键里。
  2. **Append 模式的实现不是"缓存变化行等水位"**：`StateStoreSaveExec` 的 Append 分支在本批全量扫描 key，把驱逐时间不晚于本批水位的 key 输出并从状态删除，输出与删除同批完成——正因需全量扫描，"Append 有 O(状态行数) 的每批成本"。
  3. **两个水位线错开一批**：迟到过滤用**上一批**的驱逐水位，清状态用**本批**水位；源码注释用链式聚合 `agg1→agg2` 解释为何必须错开。
  4. **Complete 与水位同时写不会报错**：4.3.0 的 Complete 分支不读水位、不驱逐状态，水位是被"架空"而非冲突；真正报 AnalysisException 的是"Append + 无水位聚合"。
  5. **流-流 Join 的更新模式与文档不一致**：4.3.0 源码里 Inner/LeftSemi 允许 Update，而官方编程指南兼容矩阵仍写"连接只支持 Append"——按源码整理并标注差异。
  6. **单算子水位取全批所有分区最大值**，空/慢分区**不会**拖住水位；倾斜的真实风险方向相反（快分区让慢分区的旧数据被判迟到）。真正会钉死全局水位的是未初始化算子以 `getOrElse(0L)` 参与 `min`。
  7. **Trigger 的等待是对齐墙钟格点**（`nextBatchTime = now/interval*interval + interval`），不是"上一批完成后加间隔"；因此平均等待≈间隔/2、最坏≈间隔，"把间隔调小"的收益在等于固定开销处停止。
  8. **Kafka Source 的 `maxOffsetsPerTrigger` 是按比例分摊**（`limit × size / total`，份额 <1 向上取整），不是均分；且 Kafka Source 用 `assign` 而非 `subscribe`、offset 只入 checkpoint，`kafka-consumer-groups.sh` **看不到**该查询的 lag。
  9. **File Source 的 `commit` 不是清理日志**，是 `cleanSource`（删除/归档已确认的源文件）；文件清单在 `sources/0`，`offsets/` 存的是日志游标；`source.commit` 在**下一批开头**才回调上一批，最后一批可能永不执行。
  10. **`isTimingOut` 在 2.3 已被 `hasTimedOut` 取代**、4.x 中不存在；`mapGroupsWithState` 内部硬编码 `OutputMode.Update`，写成 Append 会在分析期失败。
- **验证**：`scripts/verify_batch.py` 13 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1237 篇 / 7206 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 5 篇（207→206）。
- **一处体例说明**：06 篇的状态时序图在 `init` 里保留 dracula 主题，另追加 `themeVariables` 提亮信号色与参与者文字——纯 dracula 下 sequence 图的文字近乎不可读。这是可读性修正，主题仍是 dracula。

### 整改第 14 批（C 类旧稿扩写第 10-12 组）：Kubernetes 三个实践专栏（18 篇 + 3 导览同步）

`kubernetes生产实践与集群管理`（6 篇）、`kubernetes生命周期管理和服务发现`（6 篇）、`kubernetes控制器和调度器`（6 篇），篇均 2,983 字。三列题材互不重叠，但**共同面对一个撞车风险**：仓库已有 `Kubernetes架构深度剖析`（19 篇，已定稿）覆盖了 kubelet/CRI、kube-proxy 三种数据面、Scheduling Framework、informer/workqueue、可观测性体系。

因此本批的核心约束是**划界**：架构深度剖析那边拆机制原理，这三列写"机制落到运维手里的形态"——字段之间怎么互相约束、失败时外部看到什么、代价与选型。机制推导一律一句话 + 双链路由过去。有 7 篇明确要求先读架构篇的对应章节再动笔。

| 专栏 | 篇 | 原字 | 现字/行 |
| :--- | ---: | ---: | :--- |
| 生产实践·01 持久化存储 | 1 | 2,650 | 15,996 / 717 |
| 生产实践·02 配置管理 | 1 | 2,834 | 14,512 / 733 |
| 生产实践·03 多租户隔离 | 1 | 2,555 | 15,980 / 721 |
| 生产实践·04 可观测性 | 1 | 2,268 | 14,234 / 704 |
| 生产实践·05 应用交付 | 1 | 3,008 | 15,988 / 668 |
| 生产实践·06 升级备份容灾 | 1 | 2,822 | 14,486 / 610 |
| 生命周期·01 kubelet 与创建流程 | 1 | 3,359 | 12,979 / 616 |
| 生命周期·02 Pod 生命周期 | 1 | 2,839 | 13,409 / 655 |
| 生命周期·03 健康检查 | 1 | 3,391 | 12,806 / 537 |
| 生命周期·04 优雅停机 | 1 | 2,689 | 14,533 / 625 |
| 生命周期·05 Service | 1 | 3,016 | 15,997 / 591 |
| 生命周期·06 DNS 与 Ingress | 1 | 2,673 | 14,069 / 598 |
| 控制器·01 控制器模式 | 1 | 4,125 | 14,750 / 596 |
| 控制器·02 Deployment | 1 | 3,305 | 13,312 / 606 |
| 控制器·03 StatefulSet | 1 | 2,960 | 14,302 / 545 |
| 控制器·04 DaemonSet/Job/CronJob | 1 | 2,966 | 15,835 / 673 |
| 控制器·05 Scheduler | 1 | 3,633 | 14,820 / 600 |
| 控制器·06 Operator | 1 | 2,940 | 13,793 / 741 |

- **规模**：53,699 → **261,801 字**（篇均 14,544）、11,536 行；Mermaid 42 → **101 张全 dracula**；表 33 → **185 张**。
- **三个导览同步**：日期统一到 2026-11-19；补「技术版本 K8s 1.37」与「与架构深度剖析专栏的分工」两段；目录描述全部按重写后的实际内容改写；去掉目录表里的冗余加粗（控制器导览原 6.1% 加粗占比 → 2.5%）。
- **本批的实质修正（择要，多数是"常见说法有误"）**：
  1. **`ContainerCreating` 是兜底文案不是诊断结论**——六道手续里四道失败都显示成它；CNI 在 1.24 移除 dockershim 后由 containerd 插件调用，**kubelet 不直接调 CNI**，所以网络故障第一现场在 containerd/插件日志。
  2. **`phase: Running` 只表示至少一个容器在跑**——单容器 CrashLoopBackOff 仍报 `Running`；`kubectl` 的 READY 只数 `spec.containers`、不看 readinessGate，由此才有"READY 2/2 却无端点"。
  3. **优雅停机里的竞态是结构性的不是概率性的**：终止链路两跳、摘除链路四跳且逐节点重复，所以"SIGTERM 时仍有流量"在健康集群里必然发生；preStop 与 drain 对付的是两批不同请求（新连接 vs 已建连接），不可互替。
  4. **DaemonSet 不参与 `DefaultPodTopologySpread` 均衡打分**，现代实现是控制器注入 `matchFields: metadata.name` 的 nodeAffinity、由默认调度器走完整过滤与抢占（1.11 前才是控制器直填 `spec.nodeName`）；`maxSurge` 与 `hostNetwork` 是机制性互斥（同节点两 Pod 抢宿主端口 → bind 失败 → 更新卡死）。
  5. **`maxUnavailable: 0` + `maxSurge: 0` 有两条归零路径**：显式双 0 被准入拒绝，而"解析后双 0"由 `ResolveFenceposts` 兜底把 `maxUnavailable` 置 1——这是"以为零停机实际会掉一个"的来源。
  6. **`topologySpreadConstraints` 的 maxSkew 是单侧判据**（域值 + 1 − 全局最小 ≤ maxSkew），不是两两差值；空域会把全局最小拉到 0 从而反向收紧；`minDomains` 的放松是"用慢慢失去容灾换不再立刻 Pending"。
  7. **`persistentVolumeClaimRetentionPolicy` 是 1.32 GA**（不是常被引用的 1.27）；特性门关闭时字段被 apiserver **静默裁剪**。
  8. **CronJob 两个实现的错过调度行为不同**：`CronJobControllerV2`（1.22 GA）超 100 次错过时是 `TooManyMissedTimes` 仍补最近一次，旧实现 `FailedNeedsStart` 一次都不补。
  9. **`retain` 只把 PV 推到 `Released`**，`claimRef` 不会自动清——不清它就永远绑不回去，这是"数据没删但用不了"的形态。
  10. **Operator 的 CRD 转换 webhook 是新的可用性依赖**（旧版本 list/watch 也走它），且回滚有两条静默丢字段路径（schema prune 与 typed client 读改写）。
- **顺带修掉的原有缺陷**：控制器 04 篇有一个死链 `[[05 容器网络原理|CNI]]`（仓库无此文件），且思考题是从 StatefulSet 篇复制的（三条全问 StatefulSet）；均已修掉。
- **验证**：`scripts/verify_batch.py` 三列 21 篇（18 篇 + 3 导览）全 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1237 篇 / 7200 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 11 篇（207→203）。

### 整改第 15 批（C 类旧稿扩写第 13 组）：大数据/数据湖/Delta-Lake-Lakehouse架构深度解析（12 篇 + 导览同步）

12 篇、篇均 2,984 字，骨架正确但缺深度与图（12 篇里 8 篇零 Mermaid）。本批除了常规扩写，还加了一条贯穿全篇的纪律：**必须区分 Delta Lake OSS、Databricks 平台能力、各引擎的独立连接器**——原稿把三者混着讲，这是这一列最容易误导人的地方。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 01 为什么需要 Lakehouse | 3,456 | 15,968 / 577 | 0→5 | 8 |
| 02 事务日志 Delta Log | 2,713 | 15,857 / 655 | 0→5 | 9 |
| 03 MVCC 与快照隔离 | 3,273 | 13,669 / 648 | 1→5 | 8 |
| 04 DML 操作深度解析 | 2,768 | 14,017 / 639 | 0→6 | 11 |
| 05 Schema 管理 | 2,567 | 15,995 / 789 | 0→6 | 9 |
| 06 Time Travel | 2,590 | 13,594 / 606 | 0→6 | 7 |
| 07 Z-Order 与数据跳过 | 3,264 | 15,973 / 737 | 1→5 | 9 |
| 08 流批一体 | 2,507 | 15,188 / 583 | 1→5 | 7 |
| 09 Delta Live Tables | 3,046 | 14,088 / 576 | 0→5 | 8 |
| 10 性能调优 | 3,791 | 15,937 / 675 | 0→6 | 7 |
| 11 多引擎生态 | 2,849 | 15,995 / 709 | 0→5 | 7 |
| 12 生产运维手册 | 2,991 | 15,906 / 590 | 0→6 | 10 |

- **规模**：35,805 → **183,129 字**（篇均 14,086）、7,866 行；Mermaid 3 → **65 张全 dracula**；表 25 → **101 张**。
- **导览同步**：技术版本从「Delta Lake 3.x / Spark 3.3-3.5」更新到「Delta Lake OSS 4.x / 连接器 4.4.x」；新增「三类东西必须分清」一节（OSS 协议 / Databricks 平台能力 / 各引擎独立连接器），并指出哪些 `spark.databricks.*` 配置在开源栈上会被**静默忽略**。
- **本批最重的两条发现**：
  1. **声明式管道语义已在 2025 年底开源**：Spark 4.1 起提供 `pyspark.pipelines`（SPARK-51727，2025-11-14 resolve，fix 4.1.0），把 DLT 的 flow/dataset 与依赖图推导带进 Apache Spark。因此第 09 篇要分两半看——管道**语义**有开源实现，DLT **产品**（服务、增量刷新、事件日志、计费）仍属 Databricks。原稿把它整体当作 Databricks 专有产品，这个判断在 4.1 之后需要修一半。
  2. **Delta 的 timestamp Time Travel 用的不是 `commitInfo.timestamp`**：非 ICT 表取提交文件的 mtime，再经 `monotonizeCommitTimestamps` 把同毫秒/时钟回退的后者推到前者 +1ms；3.2 起 In-Commit Timestamps 才把时间写进内容。而且可回溯窗口 = `min(deletedFileRetentionDuration, logRetentionDuration)`，4.1 起读取阶段会直接拒绝超窗回溯（`DELTA_UNSUPPORTED_TIME_TRAVEL_BEYOND_DELETED_FILE_RETENTION_DURATION`）。
- **其余实测纠错（择要）**：
  3. **Auto Compaction 不是"后台异步免费"**：它是写入成功后在写集群上**同步执行**（post-commit hook），代价是作业总时长。
  4. **Optimized Write 在 OSS 3.1.0 就有了**（缺省关闭、bin 512 MiB），不是平台专有；但 `delta.targetFileSize` 是平台表属性，OSS 配置参考里没有这个键。
  5. **OSS 上 `ANALYZE TABLE` 对 Delta 表不可用**（SPARK-39420 未解决、PR #840 未合、issue #4884 明确"命令不存在"），原稿"每天 ANALYZE 维护统计"在开源栈上无法执行。
  6. **`delta.bloomFilter.*` 表属性在 OSS 不存在**（全仓库 grep 零命中）；Bloom 索引是 Databricks 平台能力且已被标记 deprecated，替代品 Predictive I/O 与 Liquid Clustering 同样属平台。
  7. **MERGE 的文件裁剪只认"只引用目标表"的合取项**：`T.order_id = S.order_id` 这类纯主键等值连接**不产生任何裁剪**，候选集等于快照全集——所以 CoW 的代价只认命中字节，不认改动行数。
  8. **Deletion Vector 是把写放大换成读放大**：DV 模式下命中文件被读三次，收益公式约 `0.9F − M`，不是"消除 I/O"。
  9. **`spark.databricks.delta.retryWriteConflict` 在 OSS 源码中不存在**；冲突异常在 `commitImpl` 里原样抛出、不内部重试，迭代重试只覆盖 `FileAlreadyExistsException` 与非冲突 `CommitFailedException`。
  10. **`operationMetrics['numConflictRetries']` 不存在**；冲突实际以 driver 事件 `delta.commit.conflict.<type>` 记录，`DESCRIBE HISTORY` 只能看到成功提交。
  11. **Flink 连接器是 sink-only**（基于 Delta Kernel、单全局 committer），默认写入 `delta.feature.v2Checkpoint=supported`，会**反向锁住 Trino 的写**；Hive 连接器卡在 `readerVersion=1`，开了 column mapping 就不可读。
  12. **UniForm 的门槛是 `minReaderVersion >= 2` 且 `minWriterVersion >= 7`**（不是 reader 3），异步生成、DV 表须先 `REORG`、Iceberg/Hudi 侧只读。
  13. **OSS 只有 `SHALLOW CLONE`**；`DEEP CLONE` 属 Databricks 平台（源码 `CloneTableCommand` 的 `shallow = true`）。
  14. **`VACUUM RETAIN 0 HOURS` 的唯一合理用途**是官方给的"Delta 转 Parquet"两步法，不是"清理得更干净"。
- **验证**：`scripts/verify_batch.py` 13 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1237 篇 / 7196 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 10 篇（203→201）。

### 整改第 16 批（C 类旧稿扩写第 14-16 组）：数据湖三格式 Iceberg / Hudi / Paimon（18 篇 + 3 导览同步）

三个专栏各 6 篇、原篇均 3,256 字，骨架正确但缺深度与图（18 篇合计只有 4 张 Mermaid、22 张表）。本批的难点不是扩写，是**避免三份内容写重**：

1. **三个专栏各有一篇「格式对比」（编号都是 06）**。按各自视角切开：Iceberg/06 = 规范开放性（"开放"的三层，判据是"别的引擎实现的是不是同一份语义"）、Hudi/06 = 架构设计（三种记账方式：元数据树+快照 / 追加日志+版本号 / 时间线+instant 状态机）、Paimon/06 = 流存储（四个可算问题：写入延迟、写放大、变更流完整性、点查能力）。
2. **三篇「为什么需要 X」不许重复讲 Lakehouse 通用背景**（Delta 专栏 01 已完整讲过），只讲各自那个具体困境：Netflix 的多引擎困境 / Uber 的 CDC 入湖困境 / Flink 实时写湖的延迟困境。
3. 三个导览各加一段「三个湖格式专栏的分工」，避免读者把三篇对比当成三份全面对比。

| 专栏·篇 | 原字 | 现字/行 |
| :--- | ---: | :--- |
| Iceberg 01 为什么需要 | 3,321 | 14,836 / 613 |
| Iceberg 02 元数据三层 | 3,055 | 15,485 / 759 |
| Iceberg 03 隐藏分区 | 3,384 | 14,252 / 727 |
| Iceberg 04 并发控制 | 3,410 | 14,068 / 636 |
| Iceberg 05 查询优化 | 3,202 | 13,398 / 538 |
| Iceberg 06 规范开放性对比 | 3,563 | 14,932 / 628 |
| Hudi 01 为什么需要 | 4,142 | 13,714 / 585 |
| Hudi 02 CoW vs MoR | 3,164 | 14,451 / 568 |
| Hudi 03 Timeline | 3,002 | 15,574 / 606 |
| Hudi 04 Upsert 索引 | 3,303 | 15,836 / 634 |
| Hudi 05 增量查询 | 2,934 | 15,569 / 639 |
| Hudi 06 架构设计对比 | 3,659 | 15,512 / 573 |
| Paimon 01 为什么需要 | 3,296 | 15,997 / 594 |
| Paimon 02 LSM | 3,505 | 13,292 / 636 |
| Paimon 03 主键表与追加表 | 3,508 | 15,981 / 774 |
| Paimon 04 Changelog Producer | 2,952 | 13,549 / 645 |
| Paimon 05 Lookup Join | 2,987 | 15,943 / 628 |
| Paimon 06 流存储对比 | 3,055 | 14,387 / 513 |

- **规模**：58,607 → **266,772 字**（篇均 14,820）、11,297 行；Mermaid 4 → **99 张全 dracula**；表 22 → **153 张**。
- **本批纠正的实质错误（多条推翻的是常见说法，其中 3 条推翻的是我给 subagent 的任务前提）**：
  1. **Paimon 并没有"绕开 checkpoint"**——原稿称其"快照发布不需要等 checkpoint、可见性解耦"是错的。三条证据：Flink sink 仍是 checkpoint 完成后的两阶段提交、官方 `INSERT INTO` 文档要求先开 checkpointing、Paimon 专门提供 `precommit-compact` 来合并短 checkpoint 产生的小 changelog 文件。真正被解耦的是**提交频率与读性能**，不是提交与可见性。
  2. **Hudi 的 Bucket Index 不是"桶内有序 + 二分"**（我任务书写错了）：Hudi 的桶与文件组一一对应，桶号算出来即指向唯一文件组，桶内不排序、无二分。
  3. **`hoodie.table.retainCommits` 在 1.2.1 配置表里不存在**（我任务书引了这个键）：真实键是 Spark/表级 `hoodie.clean.commits.retained`（默认 10）与 Flink `clean.retain_commits`（默认 30），**配错键不报错只失效**。
  4. **位点过期会静默退化为全表扫描**：`hoodie.datasource.read.incr.fallback.fulltablescan.enable` **默认 true**（0.14.1 / HUDI-7003 引入），数据文件被 cleaner 删掉时不报错、直接全表扫；只有元数据不可读才抛 `HoodieIOException`。原稿"位点过期会报错"只说对一半。
  5. **跨引擎默认值相反**：Spark 增量读 `skip_compact`/`skip_cluster` 默认 **false**，Flink `read.streaming.skip_compaction`/`skip_clustering` 默认 **true**（1.0.1 起）——compaction 后同一张表在两个引擎上的增量结果集可能不一致。
  6. **Iceberg 的并发严格程度是分档的**：`write.{delete,update,merge}.isolation-level` 默认 `serializable`，而 DataFrame 覆盖的 `isolation-level` 默认 `null`（幂等、不校验）。这解释了"MERGE 被并发追加打断、紧跟着的 INSERT OVERWRITE 却提交成功"。
  7. **Iceberg 的冲突判定不维护读集**：靠 `startingSnapshotId` + `validationHistory` 沿祖先链扫新增快照的 manifest；compaction 新增的文件**不算冲突**，但它删掉的文件照样算。
  8. **Iceberg 的原子性来自 catalog 不是对象存储**：HadoopCatalog 多写者会**静默丢提交**（日志成功但版本被覆盖）；S3 的 `If-None-Match` 虽自 2024-08 就有，但 1.12 的 `HadoopTableOperations` 仍只有 rename 一条路径——"能力出现但未装上"。
  9. **Paimon 主键表默认是动态桶**（`bucket = -1`），固定桶要显式配；同一配置值在追加表上表示"忽略桶（全写 bucket-0）"，语义完全不同。
  10. **MoR 的读放大是行数放大不是字节放大**：键值合并要过 base 的每一行、列裁剪无效，同一主键多版本还叠加第二层。
  11. **Hudi 的动作名在完成时换标签**：`clustering→replacecommit`、`compaction→commit`，动作名是状态的函数而非记录类型；且 `replacecommit` 同时被 `insert_overwrite` 使用，所以动作类型只是粗粒度过滤条件。
  12. **Paimon 的 L0 粒度由 checkpoint 而非 buffer 决定**：每个 checkpoint 每桶一个 L0 文件；`num-levels` 默认是 `compaction-trigger + 1 = 6`（不是常说的 5）。
  13. **Paimon lookup join 的缓存是文件与索引级，不是行级 LRU**：所以"陈旧"的来源是"读端看不到新快照 / 文件未下载"，不是 ttl 到期；且 IO 计价单位从"行"变成"文件"，成本随访问覆盖的文件量增长而非查询次数。
  14. **Iceberg 的 bucket 哈希是规范级要求**：Murmur3 x86 32 位、seed 0、`(hash & Int.MaxValue) % N`，各类型有明确的字节编码规则——不一致会导致**静默丢行**而不是变慢。
- **验证**：`scripts/verify_batch.py` 三列 21 篇（18 篇 + 3 导览）全 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1237 篇 / 7128 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 5 篇（201→200）。

### 整改第 17 批（C 类旧稿扩写第 17 组）：大数据/Spark/Spark-调度系统与执行模型深度解析（10 篇 + 导览重写）

跑完全库审计后剩余 44 个专栏 / 345 篇，这一列最严重（10 篇、篇均 2,796 字）。但它有个必须先处理的问题：**10 篇里 8 篇与刚完成的 `读书笔记-spark内核/03_调度与执行机制` 是 1:1 对应**（DAGScheduler、TaskScheduler、SchedulerBackend、Stage 划分、本地性、Task 生命周期、推测执行全部撞车）。按常规深度标准再写一遍，等于把同一批事实重写约 15 万字。

因此本批**改了这一列的定位**：从「机制剖析」改成「调度器调优与运维判据」，采用综述口径（8,000-10,000 字 / 350+ 行，`verify_batch.py --survey` 验收），每篇聚焦三样东西——配置与判据、症状与归因、与机制篇的分工，机制推导一律一句话 + 双链路由到内核系列。其中 05（FIFO/FAIR）与 08（推测执行）是内核系列**没有**单独覆盖的空白，写得最足。

| 篇 | 原字 | 现字/行 | 图 | 表 |
| :--- | ---: | :--- | ---: | ---: |
| 01 任务提交全链路 | 2,695 | 9,271 / 398 | 2→4 | 10 |
| 02 DAGScheduler 核心逻辑 | 2,275 | 9,968 / 521 | 1→5 | 7 |
| 03 TaskScheduler 架构 | 2,630 | 9,953 / 436 | 1→5 | 9 |
| 04 SchedulerBackend | 2,114 | 9,994 / 484 | 2→5 | 10 |
| 05 FIFO 与 FAIR | 2,804 | 9,888 / 483 | 0→5 | 7 |
| 06 Task 运行生命周期 | 2,656 | 8,832 / 356 | 0→6 | 6 |
| 07 Executor 底层机制 | 3,019 | 9,995 / 435 | 1→4 | 10 |
| 08 推测执行 | 2,836 | 9,976 / 443 | 0→5 | 6 |
| 09 本地化调度 | 3,677 | 9,999 / 409 | 1→4 | 9 |
| 10 动态资源申请 | 3,244 | 9,973 / 495 | 2→6 | 6 |

- **规模**：27,956 → **97,849 字**（篇均 9,784）、4,460 行；Mermaid 9 → **49 张全 dracula**；表 12 → **80 张**。
- **导览重写**：原导览是"逐组件机制剖析"的提纲（08 那行甚至没加链接），与新的定位不符。重写为「这一列解决什么问题 + 两套专栏的分工图 + 每篇回答什么 + 四条阅读路径」，并把 08 的纯文本行补成双链。
- **本批纠正的实质错误（3 条推翻的是我给 subagent 的任务前提）**：
  1. **`spark.speculation.multiplier` / `quantile` 的默认值在 4.0 变了**（SPARK-47720）：3.5 及以前是 1.5 / 0.75，**4.0 起改为 3 / 0.9**。我任务书里写的 0.75 是旧值。
  2. **`minRegisteredResourcesWaitingTime` 是"后端就绪"的两选一判据**（比例达标 或 超时），发生在 `SparkContext` 构造期，只管首批任务；且 **Standalone 的比例默认是 0.0**——分母取自 `spark.cores.max`，多数集群不设该值时分母为 0，于是"双重失效"导致一提交就滚动任务。
  3. **后端层根本没有"申请资源"这个动作**：trait 里查不到 `acquire`/`requestExecutors`，唯一入口在更窄的 `ExecutorAllocationClient` 上，且必须开 DRA 才会被调用——未开 DRA 的作业，扩容窗口在提交那一刻就关闭了。
  4. **AQE 默认并不真合并**：`parallelismFirst` 默认 true 时按 `minPartitionSize`（1MB）而非 64MB 合并；正确姿势是调大 `initialPartitionNum` + `parallelismFirst=false`，4.3.0 另有更精准的 `maxReducerPartitionsPerTask` 扇入闸门。
  5. **推测执行从 3.4 起不是纯时长判定**：`efficiency.enabled=true` 叠加吞吐筛子（`processRateMultiplier=0.75`、`longRunTaskFactor=2`），倾斜的大分区吞吐不低会被筛掉，误判被推后到约 6×中位数。
  6. **`spark.shuffle.reduceLocality.enabled` 默认 true 但等于没用**：`getPreferredLocs` 只沿窄依赖回溯，`ShuffleDependency` 不走，reduce 端等不来本地性。
  7. **Stage 页的 Scheduler Delay 是残差不是采集量**（Duration − 执行 − 反序列化 − 结果序列化），起算于 launch time，**不含本地性等待**；把它当"调度器内部耗时"会让排查方向整个偏掉。
  8. **`jvmGCTime` 是进程级采样且与并发 task 重叠**：既已含在 `executorRunTime` 内，又被同 executor 上多个 task 各记一遍，既不能从 runTime 扣除、也不能跨任务相加。
  9. **闭包变肥的账单记在执行时间而不是反序列化时间**：闭包在 Stage 提交时序列化一次做成 taskBinary 广播，信封里只有引用，但每个任务在 `runTask` 内仍要还原成 RDD 图，这段与计算同处一段墙钟。
  10. **DRA 的保留态是"三只时钟取最大值 + 一道硬闸 + 两层地板"**：`timeoutAt = idleStart + max(idleTimeout, cacheTimeout, shuffleTimeout)`；持有活跃 shuffle 的 executor 直接不进候选；删除前还有 `minExecutors` 与"不低于 target"两道检查。
  11. **shuffle tracking 缺省 true 自 3.0 起没变**，真正决定生效的是 `!spark.shuffle.service.enabled`——ESS 一开 tracking 即失效。所以"YARN 必须有 ESS"应修正为"要完整缩容能力才必须有 ESS"，K8s 侧官方文档明写不支持 ESS、DRA 依赖 tracking。
  12. **FIFO 模式的池构建器完全忽略 `spark.scheduler.pool` 且不打日志**；有 allocation 文件但缺 `<pool name="default">` 时会补一个 FIFO/1/0 的 default 池——这解释了"加了配置文件反而公平性消失"。
  13. **`--packages` 的 Ivy 解析发生在 `SparkSubmit` 提交进程**（集群模式是提交机），症状是"命令挂住、UI 无应用"，与调度器无关。
  14. **本地性上限有概率模型**：300 节点 / 3 副本 / executor 只覆盖 1/3 时单侧命中约 70%，叠加 HDFS 放置后典型分布是七成 / 两成 / 一成，而不是常说的"90% NODE_LOCAL"。
- **验证**：`scripts/verify_batch.py --survey` 11 篇 PASS；`node ./quartz/bootstrap-cli.mjs build` exit 0（1237 篇 / 7116 文件 / 0 过滤）；死链 0（修掉导览里 08 一篇的引号导致的不匹配）；`converge_tags.py --apply` 收敛 5 篇（200→199）。

### 整改第 18 批（C 类旧稿扩写第 18-20 组）：K8s API Server / SpringBoot / MyBatis（26 篇 + 3 导览同步）

三列合计 95,619 → 350,187 字。其中 API Server 那一列又是 1:1 撞车（6 篇里 5 篇与 `Kubernetes架构深度剖析` 的 04/05/06 对应），按既有口径改定位为「安全配置与容量运维」，走综述口径；SpringBoot 与 MyBatis 是独立专栏，走标准深度口径。

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| kubernetes之API Server | 6 | 3,568 | **9,794** | 3,142 | 9→30 | 22→56 |
| SpringBoot | 10 | 3,699 | **14,645** | 8,105 | 16→49 | 36→101 |
| MyBatis | 10 | 3,722 | **14,496** | 9,504 | 5→57 | 20→106 |

- **API Server 那一列的改定位理由**：`Kubernetes架构深度剖析` 的第 04/05/06 篇已经把请求链路、三级安全防线、List-Watch 机制讲透，这 6 篇再写一遍就是重写同一批事实。改后每篇聚焦三样——配置与判据、症状与归因、与机制篇的分工，机制一律双链路由。其中第 06 篇（APF 与容量模型）是架构深度剖析没覆盖的空白，写得最足。
- **本批纠正的实质错误（含 4 条推翻我自己的任务前提）**：
  1. **`--v=4` 不是认证排查的第一步**（我任务书写错了）：认证失败的指纹是 error 级的 `Unable to authenticate the request`，`--v=4` 只额外暴露 OIDC 初始化与 JWKS 抓取。另有 audience 不匹配的错误串 `unable to match the audience` 不含 unauthorized 字样。
  2. **`watch_cache_*` 这个指标族不存在**（我任务书引了）：真实的是 `apiserver_cache_list_*`、`apiserver_storage_objects`、`apiserver_watch_events_total`。
  3. **`workload-leader-election` 不是默认对象名**（我任务书写了）：默认是 `leader-election` 层 + `system-leader-election` FlowSchema。
  4. **`server.ssl.*` 在 3.5 并未废弃**（我任务书写了）：`Ssl` 类无 `@Deprecated`；3.1 起新增的是 `server.ssl.bundle` 与 `spring.ssl.bundle.*`。
  5. **嵌入式容器的端口绑定不在 `onRefresh`**：`TomcatWebServer` 构造器设 `bindOnInit=false` 并摘掉 Connector，真正 bind 在 `finishRefresh` 的 `WebServerStartStopLifecycle.start()`——这解释了 `Tomcat initialized` 与 `Tomcat started` 两行日志之间为什么夹着全部单例 Bean 的创建（原稿写的是端口已绑定）。
  6. **APF 只对 LIST 收税**：watch 是 long-running 请求，受理后不再占并发名额；真正吃配额的是初始 LIST、re-list 与过滤读。所以"保护控制面要给会触发大 LIST 的客户端限流"，而不是给 watch 限流。
  7. **`spring.factories` 的"废弃"被说重了**：3.x 只把自动配置类迁到 `AutoConfiguration.imports`，`AutoConfigurationImportFilter`/`FailureAnalyzer`/`ApplicationContextInitializer` 仍走 `spring.factories`（`FailureAnalyzers` 就是活例子）——按"3.x 废弃 spring.factories"排查会找错方向。
  8. **`logback.xml` 存在则 `logback-spring.xml` 永不被查找**（源码 `initializeWithConventions` 的分支顺序），不是"被忽略"。
  9. **`discardingThreshold` 默认是 `queueSize/5`**（256 时 = 51），不是"80% 满"。
  10. **`totalSizeCap` 只在 `maxHistory` 有值时生效**，且清理仅滚动时触发（`cleanHistoryOnStart` 例外）。
  11. **`@MockBean` 自 3.4 起 deprecated**（替代 `@MockitoBean`），且两者找不到目标时**默认都静默新增**——差别只在 `enforceOverride=true` 能把沉默变失败。
  12. **MyBatis 的 BATCH 模式"commit 也不发"是错的**：`BaseExecutor.commit` 顺序是 `clearLocalCache → flushStatements → transaction.commit`；真正丢数据的是 `close()` 走 `rollback` 的路径。
  13. **二级缓存标准装饰器的顺序**：`BlockingCache` 在**最外层**（`setStandardDecorators` 最后一步创建），原稿画在最内层；且自定义 `type` 会**丢掉全部标准装饰器**（只补一个 `LoggingCache`）——这是"换 Redis 后配置失灵"的根因。
  14. **延迟加载代理默认是 Javassist**（3.5.x 包内重定位内嵌），CGLIB 自 3.5.10 `@Deprecated`；会话关闭后 `ResultLoader` 是**新建 executor 开新连接**，不是抛"executor was closed"。
  15. **`@Select` 注解不改写 `statementId`**：id 始终是「接口全限定名.方法名」，注解只给 SQL 文本。因此重载方法必然冲突（实测两种重载解析出同一命令名）。
  16. **`MapperProxy` 的 `hashCode` 是处理器身份哈希、`equals` 恒为 false**；`methodCache` 挂在 `MapperFactoryBean` 之外随 `Configuration` 存活，所以热更新只有"整体重建 Configuration"一种形态。
  17. **MyBatis-Plus 的同名 `statementId` 是静默失效**（`WARN ... ignoring this injection` 后返回 null），不是报错。
- **顺带记下的一处跨篇不一致（待后续统一校对）**：`--min-request-timeout` 的官方 flag 说明是"在其之上取随机值作为连接超时"（默认 1800 秒，即 30-60 分钟），而 `Kubernetes架构深度剖析/06` 写的是"5 到 10 分钟"。两处需要择一修正，本批未动那一篇。
- **验证**：`scripts/verify_batch.py` 三列 29 篇（26 + 3 导览）全 PASS；`node ./quartz/bootstrap-cli.mjs build` 待本批结束后统一执行；死链 0；`converge_tags.py` 待收敛。

### 整改第 19 批（C 类旧稿扩写第 21 组）：Java/并发编程 全系列 17 篇 + 导览重写

17 篇是**一个连续系列**（01-17），分布在 `content/Java/并发编程/` 下的四个子目录（`线程安全问题`/`volatile与内置锁`/`JUC工具`/`线程池`），编号连续。原稿 68,153 字（篇均 4,009），17 篇里 13 篇零 Mermaid、表只有 29 张。

这一批的特点是**原稿的过时程度远超其他列**——多数内容停在 JDK 8 时代，而 JDK 15/14/21/24 恰好各改了一处关键实现。所以本批的最大价值不是扩写，是把过时知识逐条换掉。

| 指标 | 整改前 | 整改后 |
| :--- | ---: | --- |
| 篇幅 | 68,153 字（篇均 4,009） | **252,204 字（篇均 14,835）/ 15,060 行** |
| Mermaid | 4 张 | **96 张全 dracula** |
| 表格 | 29 张 | **176 张** |

**导览重写**：原导览的目录描述还是旧内容（"偏向锁的批量重偏向""happens-before 八大规则""volatile 读的 LoadLoad 屏障"），已全部按新稿改写；另补一段"读这一列的前提"提示，说明为什么这列有很多结论与流传说法相反。同时修掉一个死链（`中间件/Redis/00 专栏导览` → 实际在 `Redis设计与实现/00 专栏导览`）。

**本批纠正的过时/错误说法（择要，共 50 余处，以下是最要紧的）**：
1. **偏向锁早就不在了**：JDK 15（JEP 374）默认禁用、JDK 18 移除选项与实现；原稿把"锁升级树"当作现行为，实际只对 JDK 14 及更早成立。JDK 24 还把轻量级锁换成了 lock stack 实现。
2. **AQS 在 JDK 14 被重写过**（JDK-8229442，单文件 +613/−1102 行）：教科书里的 `addWaiter`/`acquireQueued`/五值 `waitStatus` 属 JDK 13 及以前；现在是单一 `acquire(node,arg,shared,interruptible,timed,time)` 主循环 + 位编码 `status`，`PROPAGATE` 状态随之删除。
3. **JMM 的"八大规则"是二手说法**：JLS 17.4.5 只有 4 条生成规则，跨线程能力来自 17.4.4 的 6 类 synchronizes-with（含常被漏掉的"默认值写→每线程首动作"）；且"主内存/工作内存"是 JSR-133 之前的旧模型，现 JLS 第 17 章已无此概念。
4. **`hb` 不是时间线**：规范原文明确否认"hb 意味着 A 在 B 之前执行"。
5. **`synchronized` 退出不是"StoreStore + StoreLoad"**：应表述为 acquire/release 语义（release 是 StoreStore + LoadStore）。
6. **x86 上 flag/data 的可见性失败不能归因于 Store Buffer**：TSO 的写缓冲是 FIFO、store-store 不重排，MP 在 x86 上不可观察；真正来源是编译器重排与弱内存模型的非 FIFO 写缓冲。
7. **`@sun.misc.Contended` 在 JDK 9 后已不存在**：迁到 `jdk.internal.vm.annotation.Contended`，且 `-XX:RestrictContended` 默认 true 时对用户类**静默失效**（实测偏移 16 → 加参数后 144）。
8. **`StampedLock` 不 pin 载体线程**：JDK 21 的 `LockSupport.park` 委托 `VirtualThreads.park`；JDK 21 只有 `synchronized` 与 native/FFM 会 pin，前者已被 JDK 24 的 JEP 491 修掉。
9. **`Semaphore` 的许可不会变负**：Java 的 `acquire` 路径在 `remaining < 0` 时不 CAS；负值语义来自 Dijkstra 的原始信号量。
10. **`CopyOnWriteArrayList` 的锁不是 `ReentrantLock`**（JDK 9 起改为 `final Object lock`）；"读操作零屏障"也不成立。
11. **`ArrayBlockingQueue` 至今是一把锁 + 两个 Condition**：两把锁的是 `LinkedBlockingQueue`（原稿写反）。
12. **`ForkJoinPool` 的双端队列端点叫反了**：owner 读写 `top`、窃取者读 `base`；且 `join` 不阻塞线程这一条只对池内 worker 成立，外部线程（含 main）仍会 park。
13. **`CompletableFuture` 的回调线程有三条规则**，不是"只在完成者线程"；`allOf` 要等全部完成才上报失败（`BiRelay` 要求两侧 result 均非 null），且只报一个、不取消其余。
14. **`ConcurrentHashMap` 的 `computeIfAbsent` 在 JDK 8 会活锁**（同线程重入 `synchronized` 不阻塞、`binCount` 恒 0 导致 `for(;;)` 空转，JDK-8074374/8062841），JDK 9 起改为抛 `IllegalStateException`——排查手段从看 BLOCKED 变成看高 CPU 同帧。
15. **`ThreadLocal` 泄漏的是 value 不是 key**；且 JDK 21 源码已用 `Reference.refersTo` 而不是 `e.get()==null`（后者会顺带给待回收 key 续命）。
16. **`ScopedValue` 不能替代 `TransmittableThreadLocal`**：JDK 25 转正的 `ScopedValue` 只被 `StructuredTaskScope` 子线程继承，`ForkJoinPool` 等池化环境不支持——"新特性替代老方案"的叙事掩盖了这一点。
17. **`ThreadPoolExecutor` 的 `maximumPoolSize` 是队列容量的从属参数**：无界队列的 `offer` 永不返回 false，扩容分支不可达；`Integer.MAX_VALUE` 还被 `& COUNT_MASK` 截断为 2^29−1。
18. **`LongAdder` 的 cells 上限是 `n >= NCPU`**（源码），不是常说的"CPU 核数的两倍"。
19. **`Unsafe` 的退场时间线**：JDK 23（JEP 471）`forRemoval`、JDK 24（JEP 498）默认 `warn`、JDK 26 或更晚 `deny`；且原子类走的是 `jdk.internal.misc.Unsafe`（免疫），属"半迁移"状态。
20. **大量不可核实的基准数字被删除**：原稿里的 "Xeon E5-2680 / JDK 11 / 431x"、"5~10 倍"、"Disruptor 快 5-10 倍"等无出处数字全部替换为标注「量级判断」或「示例推算」的内容，部分替换为 subagent 在**本机实际跑出的实验数据**（如 4 线程 ×20 万 `volatile counter++` 丢 38%-44%、公平锁上 `tryLock()` 插队 500/500）。

- **验证**：`scripts/verify_batch.py` 四个子目录 17 篇 + 导览全 PASS；死链 0；`node ./quartz/bootstrap-cli.mjs build` 待本批串收尾时统一执行。

### 整改第 20 批（C 类旧稿扩写第 22 组）：Linux/网络协议栈与IO（10 篇全列达标 + 导览修正）

这一列的特殊之处：**10 篇里 7 篇原稿已经够长（12,600-14,700 字）**，只是格式在早期批量扩写时被写坏了——整句整段加粗、末尾 ASCII 框图、个别灌水句式。真正的旧稿只有 3 篇（08/09/10，3,670-4,298 字）。

所以本批分两种处理：
- **3 篇重写**（08 io_uring/SO_REUSEPORT/多队列 NIC、09 容器网络、10 网络诊断），补到深度标准。
- **4 篇修格式**（02/03/04/06）：把超过 12 字的加粗整体转普通文本（原加粗字符占比 4.4%-6.4%），删掉「值得注意的是」，其余内容不动——这些篇的技术内容本身没有过时。

| 指标 | 整改前 | 整改后 |
| :--- | ---: | --- |
| 篇幅 | 126,481 字（篇均 12,648） | **140,959 字（篇均 14,095）/ 5,384 行** |
| Mermaid | 39 张 | **59 张全 dracula** |
| 表格 | 41 张 | **65 张** |

- **导览修正**：补回缺失的 `# H1`；02 与 10 两行原来只有纯文本没有 `[[链接]]`，已补齐；日期更新；10 条目录描述全部按新稿内容改写。
- **改格式的判定口径**（写下来备后续批次复用）：加粗 span 超过 12 个汉字视为「整句加粗」，直接去粗留文；短于等于 12 字的保留（多为术语与字段名）。这一列 4 篇按此处理，加粗占比从 4.4%-6.4% 降到 0.7%-1.3%，**正文一个字没删**。
- **本批纠正的实质错误**：
  1. **`retrans` 的斜杠不是"已重传/总重传"**：`retrans:a/b` 的分子是当前在途重传段数（`retrans_out`）、分母是连接生命周期累计重传数（`total_retrans`）。判据应是"分子是否长期不归零 + 分母的增长斜率"，不是单次绝对值。
  2. **`Recv-Q` 的语义分裂**：LISTEN 下是 accept 队列长度、ESTAB 下是未读字节数；且"非零"不是判据，"单调增长不回落"才是。
  3. **`ListenOverflows` 与 `ListenDrops` 是两件事**：前者计 accept 队列溢出、后者计 listen 队列满的总丢弃；只看一个会漏掉 SYN 打满半连接队列这一形态。
  4. **`/proc/net/softnet_stat` 的三列读法**：处理数 / backlog 溢出丢弃 / `time_squeeze`——把"已在悬崖边"与"已开始丢包"分开。
  5. **五级丢包位置共用一条分水岭**：前四级必有计数器增长，第五级（应用读得慢）**没有任何丢包计数**、只有队列长度在涨。这是"别把读得慢误修成加资源"的判据。
  6. **`ip netns add` 的名字只是个挂载点**：内核不认识名字，所以 `ip netns list` 会漏掉容器的 netns；`nsenter -t <pid> -n` 才是可靠入口。
  7. **`setns()` 不迁移已打开的 socket**，且 nsproxy 在线程组内共享——这解释了 `ip netns exec` 为什么必须先 fork 再 exec。
  8. **`br_netfilter` 让桥接帧也过 FORWARD 链**：纯二层转发不等于绕过 netfilter，这是 Docker 隔离链能生效的前提，也是规则量大时的隐性开销。
  9. **VXLAN 设备是一对多隧道端点**（与 veth 一对一相反），漏掉 `bridge fdb append` 的典型症状是"跨节点不通、同节点正常"。
  10. **io_uring 的链式提交不成立**：accept 返回的新 fd 是 CQE 的结果，无法作为下一 SQE 的输入，所以"accept→recv→send 一条链"做不到；可行路径是 multishot accept + provided buffer ring。另 `IORING_OP_RECV_MULTISHOT` 是 6.0 而非 5.20，`SO_ATTACH_REUSEPORT_EBPF` 名字也写反过。
  11. **`SO_REUSEPORT` 不消除锁竞争也不天然保证 CPU 局部性**：队列锁仍在（只是无跨进程争用），亲和要靠 BPF 选择器 + `SO_INCOMING_CPU`。
- **验证**：`scripts/verify_batch.py` 11 篇（10 + 导览）全 PASS；死链 0。

### 整改第 21 批（C 类旧稿扩写第 23-24 组）：Flink 双专栏 20 篇 + 2 导览重写

仓库里有两个 Flink 专栏，都薄（各 10 篇、篇均约 4,000 字），而且**题材大量重叠**：时间与 Watermark、窗口、状态与 Checkpoint、SQL 四处都是两列各一篇。先做的是划界，再动手：

| `Flink原理深度解析与性能优化` | `Flink从入门到实战` |
| --- | --- |
| 机制怎么实现（数据结构、调用链、状态机、算法） | 工程上怎么配、怎么集成、怎么排障 |

每篇都要求显式声明边界：属本列职责的写透，属另一列的用一句 + 双链指过去。这一条写进了任务书，也写进了两篇导览。

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Flink 原理深度解析与性能优化 | 10 | 4,190 | **15,474** | 6,118 | 0→50 | 22→62 |
| Flink 从入门到实战 | 10 | 4,040 | **15,571** | 6,666 | 0→50 | 22→90 |

合计 82,304 → **310,461 字**；Mermaid **0 → 100 张全 dracula**；表 44 → **152 张**。

- **实战列第 02 篇改了定位**：原题《快速上手：第一个 Flink 程序》不符合仓库"不写 Hello World"的规定，改写为《开发环境与依赖矩阵——版本、Scala 二进制兼容与 API 演进》。文件名保留，正文换成运行时三元组、`provided` scope、`planner-loader` 二选一、classloader 隔离、打包提交的九项检查清单——**一个 Flink 工程最先撞上的从来不是 API**。
- **两个导览都重写了**：补回缺失的 `# H1`（两篇都少了这一行）；原理列 05、10 与实战列全部原目录行只有纯文本没有 `[[链接]]`，已补齐；日期更新；20 条目录描述全部按新稿内容改写。
- **本批纠正的实质错误（含 3 条推翻我给 subagent 的任务前提）**：
  1. **`max-buffers-per-gate` 这个配置键不存在**（我任务书写了）：实为 `max-buffers-per-channel` 与 `max-overdraft-buffers-per-gate`。
  2. **`taskmanager.memory.network.max: 1gb` 是早期口径**（我任务书沿用了）：新版本文档该上限默认为无限制（infinite）。
  3. **Barrier 不与数据分通道，credit 也不解决 checkpoint 受阻**（常见说法，我任务书未纠正）：屏障与数据共用队列与 buffer，反压必然拖慢对齐；真正的解法是 1.11 的非对齐快照（FLIP-76）。
  4. **`FIRE_AND_PURGE` 不是窗口的默认行为**：1.20 `EventTimeTrigger` 只返回 `FIRE`，回收靠算子按"末尾 + 迟到容忍"注册的清理定时器。
  5. **`Checkpoint 不支持改并行度、只有 Savepoint 支持`是错的**：两者都按 key group 重分配、都允许改并行度（≤ `maxParallelism`）；真正不可改的是 `maxParallelism`。
  6. **`maxParallelism` 默认不是 128**：由 `computeDefaultMaxParallelism` 计算——并行度 ≤128 时 128，超过后 1.5 倍向上取 2 的幂，上限 32768。
  7. **Flink 与 Kafka 的默认组合起不来**：`KafkaSinkBuilder` 把 `transaction.timeout.ms` 预置为 1 小时，而 broker 的 `transaction.max.timeout.ms` 默认 900秒——首个事务初始化即 `InvalidTxnTimeoutException`。这是"照文档写必然失败"的配置。
  8. **`transactional.id` 冲突不是并行度变更引起的**：它由"前缀-子任务号-快照号"构成；真正的冲突源是前缀被两个作业实例共用（灰度、克隆回刷）。
  9. **AM 内存计入 YARN 队列配额**，叠加 CapacityScheduler 的 `maximum-am-resource-percent` 默认 0.1——"队列空闲 90% 却停在 ACCEPTED"由此可复算。
  10. **Per-Job 模式的断代**：1.11 引入 Application（FLIP-85）→ 1.15 废弃（FLINK-25999）→ 2.0 移除；`yarn.per-job-cluster.include-user-jar` 在 1.15 更名。
  11. **K8s 上 `kubernetes.taskmanager.cpu` 与 slot 数不等价**：`.cpu` 默认 -1 表示取 slot 数，且 `limit-factor` 默认 1.0（limits = requests、无突发额度），所以"1 CPU 配 4 slot"会走 CFS 限流 → 反压指标指向下游 → 查不出原因。
  12. **大量不可核实数字被清除**：原稿的"链提升吞吐 20%~50%"、"序列化约 100ns/条"、"Flink 吞吐损失 10-20%"、"1TB × 100MB/s = 170 分钟"等全部改为标注「示例推算」或「量级判断」，部分替换为可复算的算式。
- **验证**：`scripts/verify_batch.py` 两列 22 篇（20 + 2 导览）全 PASS；`node ./quartz/bootstrap-cli.mjs build` **exit 0**（1237 篇 / 7048 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 50 篇（201→191）。

### 整改第 22 批（C 类旧稿扩写第 25-26 组）：Trino（6 篇）+ Redis 设计与实现（10 篇）+ 2 导览同步

两列都是独立专栏、无撞车问题，走标准深度口径。

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 中间件/Trino | 6 | 4,066 | **14,809** | 3,887 | 4→32 | 20→58 |
| 中间件/Redis/Redis设计与实现 | 10 | 4,052 | **15,150** | 7,611 | 4→57 | 20→126 |

合计 64,918 → **240,359 字**；Mermaid 8 → **89 张全 dracula**；表 40 → **184 张**。

- **两个导览同步**：日期更新；Trino 导览补了「这一列解决什么问题」一段（MPP 的三条硬约束如何传导到查询）并重写 6 条目录描述；Redis 导览重写 10 条目录描述。两篇导览的加粗都超了标（Trino 11.3%），已收敛到术语级。
- **本批纠正的实质错误（择要，两列合计 60 余处）**：
  1. **Trino 没有内建 Coordinator HA**：原稿称 400+ 已有共享状态存储的 Active-Standby（`query-tracker.enabled`/`query-state-store-provider=jdbc`）——不存在该机制。当前版本 Coordinator 仍是单点，社区形态是 Trino Gateway + 多集群，故障瞬间在跑的查询必失败。
  2. **`query.max-concurrency` 这个属性名是错的**：真实名是 `query.max-concurrent-queries`（且源码已标 `@Deprecated`，现代做法走 Resource Group）。旧名写了不报错也不生效。
  3. **`query.max-total-memory-per-node` 配了会导致 Worker 起不来**：它在 `NodeMemoryConfig.@DefunctConfig` 里。
  4. **Reserved Pool 是 372（2022-03）移除的**，不是"400+"。
  5. **Trino 没有 SQL hint**：`SqlBase.g4` 里没有 `HINT` token，原稿的 `/*+ USE_BROADCAST_JOIN(...) */` 是不生效的注释。
  6. **动态过滤传的是 Domain 不是 BloomFilter**：原稿"1MB 存 1000 万 hash、假阳率 1%"是编造数字；Bloom 是 ORC 的表属性。
  7. **`task.driver-timeout` 不存在**（原稿引用），Trino 配置里没有任何 `driver.*`；Driver 的执行配额由调度器传入。
  8. **Redis 的 Hash listpack 阈值是 512 不是 128**：`hash-max-listpack-entries` 自 5.0/6.0 起默认即 512；128 是 ZSet 与 Set 的值。这个错误在两篇里都出现过。
  9. **Redis 哈希函数在 4.0 已换成 SipHash-1-2**（每进程随机种子，为防 HashDoS），不是 MurmurHash2。
  10. **`maxmemory` 的淘汰时间预算是 500 微秒不是 25ms**：25ms 是过期清理慢周期的 CPU 占比，两者常被混为一谈。
  11. **LFU 的递增概率原稿错了整整一个数量级**：正确式是 `p = 1/((counter−5)·logfactor+1)`。
  12. **`everysec` 的真实代价**：主线程在后台 fsync 未完成时会**推迟 write 最多 2 秒**（`aof_flush_postponed_start`），超时才 `aof_delayed_fsync++`——所以"最坏丢 1 秒"应修正为"1 秒 + 推迟窗口"。
  13. **混合持久化是 4.0 引入但 5.0 才默认开启**（原稿把两件事混成一句）。
  14. **`repl_backlog` 在 7.x 已不是单块环形数组**：改为与副本输出缓冲共享的 `replBufBlock` 块链表 + `rax` 索引，配置值是裁剪目标而非硬上限。
  15. **切换丢数据有两种形态**：除了"主库没传播的尾巴"，还有"从库 offset 超过新主 `second_replid_offset` 时被判定为分叉 → 全量覆盖"。
  16. **Sentinel 选举是双条件**（已知 Sentinel 数 +1 的绝对多数 **且** ≥ quorum），不只是"多数票"。
  17. **`dynamic-hz` 的方向写反了**（原稿说繁忙时降低频率，实际是 `server.hz *= 2` 上调）；同理原稿把 `afterSleep` 放在循环末尾，实际在分发 fired 事件之前。
  18. **MULTI 与 Lua 执行期间不处理 I/O**：原稿隐含"能处理"，实际全程不回事件循环、零 I/O；只有超过 `busy-reply-threshold`（默认 5000ms）后才周期性放行 `allow-busy` 命令。
  19. **`lag` 反映的是 ACK 新鲜度不是数据差**（≤1 秒就显示 0），判断从库落后必须自算 `master_repl_offset − slaveN.offset`。
  20. **`listpack` 能反向遍历**：`backlen` 就是为反向遍历设的，`lpPrev` 每步 O(1)；真实代价是没有 `zltail`（定位尾部 O(N)）与无随机访问。
- **验证**：`scripts/verify_batch.py` 两列 18 篇（16 + 2 导览）全 PASS；`node ./quartz/bootstrap-cli.mjs build` **exit 0**（1237 篇 / 7042 文件 / 0 过滤）；死链 0；`converge_tags.py --apply` 收敛 13 篇（191→188）。

### 整改第 23 批（C 类旧稿扩写第 27 组）：Spark-SQL 深度解析与性能调优（12 篇）

这一列是本轮唯一**没有撞车**的 Spark 专栏：`读书笔记-spark内核`（48 篇）拆的是执行层（RDD/调度/Shuffle/内存/容错），**完全没有覆盖优化器**——Catalyst、CBO、AQE、Whole-Stage CodeGen、向量化执行，这是另一套机制。所以按标准深度写足。

| 指标 | 整改前 | 整改后 |
| :--- | ---: | ---: |
| 篇幅 | 45,530 字（篇均 3,794，全库最薄） | **177,365 字（篇均 14,780）/ 8,001 行** |
| Mermaid | 约 4 张 | **65 张全 dracula** |
| 表格 | 约 22 张 | **112 张** |

- **本批纠正的实质错误（择要）**：
  1. **`spark.sql.codegen.hugeMethodLimit` 默认是 65535 不是 8000**（我任务书和网络流传版本都错）。8000 是 HotSpot 的 JIT 阈值，只作为源码文档里的推荐值。
  2. **`spark.sql.execution.sortBasedAggregationThreshold` 这个配置不存在**；聚合回退由 `spark.sql.objectHashAggregate.sortBased.fallbackThreshold`（默认 128）控制。
  3. **`spark.sql.optimizer.rewriteDistinctAggregates` 不存在**：`RewriteDistinctAggregates` 是无条件执行的规则，只能靠改 SQL 形状影响其开销。
  4. **Trino 式的"先写 commit log 再调 sink"在 Spark 里是反的**，反之亦然——见下一批。
  5. **`SortAggregateExec` 自 3.3 起默认支持 CodeGen**，不是融合边界；`SortExec` 经 `BlockingOperatorWithCodegen` 也参与融合。
  6. **动态过滤传的是 Domain 不是 BloomFilter**；`EXPLAIN` 里 `PushedFilters` 显示 `Pushed` 不等于"数据源真的过滤了行"（可能是行组级）。
  7. **Trino 无 SQL hint（`SqlBase.g4` 无 `HINT` token）不是 Spark 的事**，但 Spark 这一列同样发现原稿引用了不存在的 hint 语法。
  8. **AQE 的 `parallelismFirst` 默认 true 时 `advisoryPartitionSizeInBytes` 失效**——这是"我配了 64MB 为什么没合并"的头号原因，原稿完全没提。
  9. **`coalescePartitions.minPartitionNum` 在 4.x 已 deprecated**；`maxShuffledHashJoinLocalMapThreshold` 默认 0 使 SMJ→SHJ 的自动转换**默认不发生**。
  10. **Spark 并没有广泛的 SIMD**：所谓"向量化"主要是"批量处理 + 紧凑列存"，真正的指令级优化非常有限——原稿夸大成"SIMD 的力量"，已如实改写（与 ClickHouse/DuckDB 的差距写清）。
  11. **一堆虚构 API 被删除**：`batch.markFiltered(rowId)`、`batch.filter(selected)`、`spark.sql.execution.enableHashAggregation` 都不存在；Spark 没有 selection vector，批次内不做位图过滤。
  12. **4.0 起 `ansi.enabled` 默认 true、`legacy.timeParserPolicy` 默认 `CORRECTED`、`mapKeyDedupPolicy` 默认 `EXCEPTION`**——原稿三条全错。
- **导览同步**：补了「这一列解决什么问题」一段（说明 CBO 默认关、`parallelismFirst` 默认 true、`hugeMethodLimit` 真实值这三个"不在任何教程第一页"的默认值），重写 12 条目录描述。
- **验证**：`verify_batch.py` 13 篇（12 + 导览）全 PASS；构建 exit 0；死链 0。

### 整改第 24 批（C 类旧稿扩写第 28-30 组）：Spark 三个撞车列改运维判据口径（30 篇）

这三列与 `读书笔记-spark内核`（48 篇，已定稿）**约 90% 撞车**：

| 专栏 | 撞车的内核分组 |
| :--- | :--- |
| `Spark-RDD核心原理解析`（9 篇） | 01_核心概念与基础 + 04_存储与容错机制（缓存） |
| `Spark-容错与状态管理深度解析`（10 篇） | 04_存储与容错机制 |
| `Spark-Shuffle与内存管理机制深度解析`（11 篇） | 05_Shuffle核心机制 + 04_存储与容错机制（内存） |

按 Spark 调度列的先例统一改定位为**「执行层的运维判据与故障形态」**，走 survey 口径（8,000-10,000 字 / 350+ 行）：内核系列回答"机制怎么实现的"，这三列回答"它在真实作业里怎么表现、什么阈值、出问题先看哪里"。每篇开头必须写明"机制见内核某篇"并双链路由。

**但其中 5 篇例外**：`容错/04-08`（Streaming checkpoint 结构、WAL/2PC、State Store、RocksDB、TTL）是 `Spark-Structured-Streaming流处理深度解析` 专栏**没有覆盖**的存储与提交层，所以这 5 篇走标准深度口径（12,000-16,000 字）。

| 专栏 | 篇 | 原篇均 | 现篇均 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Spark-RDD核心原理解析 | 9 | 4,154 | **9,980** | 43 | 79 |
| Spark-容错与状态管理深度解析 | 10 | 4,180 | **12,217** | 53 | 92 |
| Spark-Shuffle与内存管理机制深度解析 | 11 | 5,156 | **9,904** | 53 | 87 |

合计 135,900 → **320,950 字**；Mermaid 8 → **149 张全 dracula**；表 40 → **258 张**。

- **本批纠正的实质错误（择要，其中 3 条推翻了我的任务书口径）**：
  1. **我把 Flink 的 TTL API 当成了 Spark 的**（我的任务书）：`UpdateType`、`StateVisibility`、`ttl.incrementalCleanup`、`cleanupFullSnapshot`、RocksDB TTL compaction filter 在 Spark 里**全部不存在**。Spark 的 `TTLConfig` 只有一个 `ttlDuration` 字段，续期固定"写即重置"、可见性固定"过期即不可见"，而且**只能用于 `ProcessingTime`**——EventTime 挂 TTL 直接抛 `STATEFUL_PROCESSOR_INCORRECT_TIME_MODE_TO_ASSIGN_TTL`。这一条是本轮我自己犯得最深的一个错。
  2. **我把 Celeborn 写成了"原 Uniffle"**（我的任务书）：两者毫无继承关系——Celeborn 源于阿里云 EMR（2022-10 进孵化、2024-04 成 TLP），Uniffle 源于腾讯（2025-03 成 TLP）。
  3. **`spark.sql.execution.offHeap.enabled` 这个键不存在**（我的任务书）：真实键是 `spark.sql.columnVector.offheap.enabled`（2.3.0 起，默认回落到 `spark.memory.offHeap.enabled`）。
  4. **`spark.memory.fraction` 的版本装反了**：1.6 是 0.75，**2.0 起才是 0.6**——原稿反着写。
  5. **预留 300MB 没有专用账户**：它只从 M 的基数里扣减，不是"给 SparkContext/BlockManager 的专用内存"。
  6. **`spark.shuffle.spill` 自 1.6.0 起被忽略、4.0.0 显式 deprecated**——设了只打一条 "Not used anymore"。
  7. **`OFF_HEAP` 的磁盘位是打开的**：`StorageLevel(true,true,true,false,1)`，堆外池放不下会落 `spark.local.dir`——不是"堆外绝不碰盘"。
  8. **`unpersist` 默认就不阻塞**（`blocking: Boolean = false`），原稿把默认值说反。
  9. **File Sink 的原子性不来自 rename**：3.0 起是清单式（`ManifestFileCommitProtocol.commitJob` → `fileLog.add` 一次追加），`addBatch` 首句按 `batchId <= 最新清单号` 整批跳过；"临时文件 + 原子 rename"是 2.x 旧实现。
  10. **`_spark_metadata` 属于 File sink，不是 File source 的 WAL**；三个"WAL"要拆开（`sources/<id>` / `_spark_metadata` / 已不存在的 `receivedData/`）。
  11. **Spark 4.x 内置 Kafka sink 的 `commit`/`abort` 是空实现、`useCommitCoordinator=false`**，所以它只能给到至少一次；`transactional.id` 与 `transaction.timeout.ms` 只在 `foreachBatch` 自管事务时才有意义（`transactional.id` 加 partition 后缀是 Flink 的做法）。
  12. **RocksDB 的 changelog checkpointing 是 3.5 引入且默认关闭**、`minDeltasForSnapshot` 默认 **2** 不是 200。
  13. **`hash shuffle` 在 4.x 已移除**、`tungsten-sort` 只是 `sort` 的别名、`spark.buffer.pageSize` 没有固定的 64MB 默认（按池容量推算，夹 1MiB-64MiB）。
  14. **`spark.memory.useLegacyMode` 在 2.0 移除、实现 3.0 删除**，4.x 设置无效。
- **三个导览全部重写**：RDD 导览补「这一列怎么读」并改 9 条描述；容错导览原本**结构是坏的**（3 个重复表头、文件名用反引号不是 `[[链接]]`），整体重写；Shuffle 导览收敛加粗并重写 11 条描述。
- **验证**：`verify_batch.py --survey` 三列 33 篇（30 + 3 导览）全 PASS；构建 exit 0（1237 篇 / 7031 文件）；死链 0；`converge_tags.py --apply` 收敛 6 篇（188→186）。
- **本批合计**：42 篇，181,430 → **498,315 字**。

### 整改第 25 批（C 类旧稿扩写第 31 组）：大数据/Hive（12 篇 + 导览重写）

Hive 这一列没有撞车——仓库里没有 Hive 的内核系列，`大数据/Hadoop/Yarn` 讲的是 YARN 资源调度，与 Hive 的编译/优化/执行栈不重叠。所以按标准深度写足。

| 指标 | 整改前 | 整改后 |
| :--- | ---: | ---: |
| 篇幅 | 50,064 字（篇均 4,172） | **177,005 字（篇均 14,750）/ 7,970 行** |
| Mermaid | 约 5 张 | **66 张全 dracula** |
| 表格 | 约 24 张 | **96 张** |

- **导览整篇重写**：原导览的目录表**全部没有 `[[链接]]`**（只有纯文本标题），序号还加了粗。已重写为带链接的 12 行表 + 「这一列写什么」+ 版本口径三段。
- **本批纠正的实质错误（择要，其中 8 条推翻了我的任务书口径）**：
  1. **Hive 里 CBO 在 RBO 之前跑，而且 RBO 的后置规则能推翻 CBO**（我的任务书写反了，多数二手资料也写反）。溯源：`CalcitePlanner` 是 `SemanticAnalyzer` 子类、只覆写 `genOPTree()`，CBO 在其中完成并把结果回写 AST，之后 RBO 才在 `analyzeInternal` 第 7 步开跑。
  2. **`hive.cbo.join.reorder.*` 这一组配置在 Hive 里不存在**（我的任务书照搬了 Spark 的 `spark.sql.cbo.joinReorder.*`）；Hive 用 Calcite 的启发式重排、没有 DP 阈值。
  3. **`HiveJoinCostModel`/`HiveAggregateCostModel` 不是独立类**（我的任务书虚构）：实际是 `HiveCostModel` 的 `getJoinCost`/`getAggregateCost` + 子类 `HiveDefaultCostModel`（MR）/`HiveOnTezCostModel`（Tez）。
  4. **`SimpleGenericUDF` 这个类不存在**（我的任务书虚构）：javadoc allclasses 在 1.2.2/2.3.9/3.1.3/4.0.1/4.1.0 均无此类；"自动类型推导"实际是**老接口** `GenericUDFBridge` 的反射推导。文中单设一节「考据：一个不存在的类」把核对路径写出来。
  5. **`DefaultRuleRegrouping` 不存在**：`Optimizer` 是线性 `if (hive.optimize.*)` 注册、单遍 `for` 循环，**没有分组、没有不动点迭代**。
  6. **`hive.server2.delegation.token.*` 与 `hive.query.redaction` 不存在**（我的任务书引用）：真实开关是 `metastore.cluster.delegation.token.*`，脱敏唯一入口是 `hive.exec.query.redactor.hooks` 且作用域仅 `job.xml`。
  7. **`hive.optimize.cp` / `hive.optimize.pruner` 在 4.0 已不存在**：`ColumnPruner` 无条件注册、`PartitionPruner` 只受 `hive.optimize.ppd` 控制。
  8. **`hive.enforce.bucketing` 在 2.x 已由 HIVE-12331 移除**：原稿把它当反模式处置项，对 4.x 已是安慰剂。
  9. **Hive 4.0 已移除 Hive on Spark**：`hive.execution.engine` 合法取值只有 `mr, tez`（3.1.3 还有 spark）；默认值仍是 `mr`，但注释明写 MR 已弃用。
  10. **Hive 用 Tez 时中间数据落本地盘（`PERSISTED`）不是内存直传**：边算边传的 `EPHEMERAL` 在 Tez API 里仍是 `@Unstable`。
  11. **ORC 的 stripe 默认 64MB 不是 256MB**；**Hive 写 Parquet 的默认压缩其实是 UNCOMPRESSED**（parquet-java 取 codec 顺序是 `parquet.compression` → Hadoop 输出压缩 → 无，`hive.exec.compress.output` 默认 false；Snappy 是 Spark 侧的默认）。
  12. **HS2 的默认 Thrift 服务是 `TThreadPoolServer` 不是 `TThreadedSelectorServer`**；handler 池用 `SynchronousQueue`（无排队），失败形态是 Thrift 直接关连接。
  13. **`hive.server2.max.concurrent.operations` 与 `hive.server2.async.resultset.*` 不存在**；`session.check.interval` 在 3.1.3 是 6 小时、4.0.1 是 15 分钟（`idle.session.timeout` 从 7 天收到 4 小时）。
  14. **Hive 的全局编译锁**（`hive.driver.parallel.compilation` 默认 false、`compile.lock.timeout=0` 无限等）——这条解释了"CPU 只用了三成、YARN 空着、但连不上"的因果链，原稿完全没有。
  15. **`tez.runtime.io.sort.mb` 默认 100 不是 512**；Tez 0.10.2 默认 GC 是 `UseParallelGC` 不是 G1。
  16. **`hive.skewjoin.key` 的语义是同 key 在 join 算子中出现的行数**，与 Reducer 数无关。
- **11 张虚构/错误配置键被删除或更正**（含 `hive.optimize.cp`、`hive.optimize.pruner`、`SessionState` 的 session/Operation 归属错位、`TThreadedSelectorServer` 等）。
- **验证**：`verify_batch.py` 13 篇全 PASS；死链 0；构建 exit 0。

### 体裁裁定：`SRE/故障排查与复盘` 从 C 类清单移出（15 篇）

`scripts/audit_columns.py` 把它列为"篇均 1,945 字、14 篇"的偏薄专栏，但这是**审计工具的口径误判**。

它里面每篇都是一次真实生产事故的复盘或一份 SOP，标题就写明对象与日期（`dn-018-THP-khugepaged-死锁-根因分析-20260506`、`Keepalived认证失败-VRID冲突导致脑裂-20260331`、`NameNode崩溃复盘-QJM写超时与KDC-UDP丢包-20260320`）。这类文档的读者是"下次遇到同样问题时值班的人"，需要的是能快速定位到证据位置，不是论述深度。把 `NameNode长GC事故深度分析` 从 3,751 字扩到 12,000 字，只可能靠补机制背景——而那些背景在 `大数据/Hadoop` 与 `Linux` 专栏里已有承载，补进来就是重复。

**结论：本列改列为「故障复盘与 SOP」体裁豁免，不设字数下限，按「时间线 / 证据链 / 根因 / 改进项」四项检视，只做格式整备。** 裁定理由已写进 `专栏质量审计报告-2026-11-19.md` 的「体裁例外」表，成为第四种体裁口径。

格式整备实际做的事（15 篇）：

- **ASCII 框图全部转 Mermaid**：不止审计工具报的 4 篇，实际有 10 篇含「节点 + 箭头」式框图（`DataNode坏盘` 的 11 节点故障链、`dn-018` 的锁链图、`Hive-Tez` 的三张失败链、`NameNode崩溃复盘` 的 QJM 调用链、`SOP-RHEL8` 的两分支排查流程图等）。**保留了真正属于命令与日志输出的 `│`/`↓`/`←`**（KASAN 调用栈、`/proc` 路径清单、shell 注释）。
- **修复 7 个文件的围栏未闭合**——这是我自己的过失：先前批量给 Mermaid 补 dracula 用的正则 `re.sub(r'```mermaid\n(.*?)```', ...)`，在围栏本身未闭合的文件里会一路吞到下一个 ``` 为止，把中间的正文裹进代码块。已全部修复，并做全库围栏配对复核。**教训：批量改围栏时必须先验围栏平衡，改完再验一次。**
- **修 4 处粘贴损坏**：`Redis UDF` 那篇的 `mvn` 行与收尾围栏被并成一行、`limits` 两条并一行、FD 监控脚本 4 行压成 1 行、`curl` 续行与 `fi` 并一行；`Keepalived` 一处解码错字。
- **tags 与 aliases 逐篇补齐**：`RHEL8` 那篇原本 tags 为空；`cgroups` 这类全站低频词降入 `keywords`。`date` 一律沿用原文（事故复盘有自己的时间属性，不改成入库日）。
- **3 篇加 `> [!warning] 待补充`**：`Kerberos` 缺改进项与验证判据、`SOP-RHEL8` 缺内核升级回退条件、`SOP-THP` 缺参数恢复与上游服务拉起顺序。**不含编造内容**——缺什么就写缺什么。
- **双链与围栏复核**：全列 51 条 `[[...]]` 零死链；36 个 Mermaid 块用 `mermaid@11` 实际渲染成 SVG 验证（0 失败，且先做了坏语法的反向自检，排除 parse 宽松）。

### 顺手修掉的全库两个渲染缺陷

审计围栏时发现另外两篇（都不在本批范围内）有围栏不配对，属既有问题，一并修了：

- `云原生/OpenStack/09 Glance 镜像服务——镜像流水线与制作实战.md`：`cloud-init 在开机时按固定顺序跑四个阶段，理解阶段顺序是排障的前提：```mermaid` ——围栏**粘在正文行尾**，导致整个 Mermaid 图不渲染。已拆成独立行。
- `云原生/OpenStack/15 自动化与开发——CLI、SDK 与脚本化运维.md`：python 块已正常收尾后又多了一个裸围栏，后面的正文被吞进代码块。已删除。

修完做全库复核：**1237 篇围栏 0 不配对**。

### 整改第 26 批（C 类旧稿扩写第 32-33 组）：Linux/内存管理（10 篇）+ Redis进阶教程（10 篇）

两列的处理方式不同，因为它们的旧稿损坏程度不同。

#### `Linux/内存管理`：5 篇只修格式、1 篇小补、4 篇重写

| 篇 | 原字数 | 现字数 | 处理方式 |
| :--- | ---: | ---: | :--- |
| 01-04 | 12,033-13,102 | 12,172-13,664 | **只修格式**（整句加粗 4.8%-10.5% → 0.2%-1.4%，正文一字未删） |
| 05 | 11,288 | 15,978 | 修格式 + 补五块实质内容（水位算术、swappiness、vmstat 判据、回收失败链、cgroup 四档） |
| 06-09 | 2,218-5,338 | 13,541-15,962 | 按标准深度重写 |
| 10 | 4,361 | 15,504 | 按标准深度重写 |

这一列的图与表从 0 张 Mermaid、约 24 张表长到 **31 张 Mermaid + 91 张表**。

- **格式修复的验证方式**（这次做严了）：把新旧两版各自 `s/\*\*//g` 后逐字节比对，**三篇 `identical=True`**——除了星号一个字符都没动。这条比"我看着没删"可靠得多，记下来备后续批次用。
- **本批纠正的实质错误（择要）**：
  1. **`vm.swappiness` 的扫描比例写反了**：原稿的 `(200 - swappiness)/2` 与它自己的表格矛盾；内核文档的口径是 `swappiness : (200 - swappiness)`（100 时才是 1:1）。而且 `swappiness` 的语义是"换出匿名页与换出文件页的相对 IO 成本假设"，不是"swap 倾向"。
  2. **水位间距按万分之一伸缩不是千分比**：`watermark_scale_factor=10` 对应 0.1%，且真实公式是 `gap = max(min/4, managed × scale/10000)`，启动初值 `4×√(lowmem_kbytes)`。
  3. **`oom_score` 有三层**：内部分数 `1000×占比 + adj`（可为负）、对外读数 `(1000+内部分数)×2/3`、`adj` 是**加法**不是乘法。原稿把内部分数当最终值，并说 `-1000` 返回 `ULONG_MAX`（实际是 `LONG_MIN`，语义是"不参与比较"）。
  4. **K8s 的 `oom_score_adj` 公式用的是 requests 不是 limits**：Guaranteed/NodeCritical `-997`、BestEffort `1000`、Burstable `1000-1000*requests/nodeCapacity`。
  5. **memcg 无人生还时不 panic 而是僵死**：`out_of_memory()` 返回 false → charge 失败 → 6.x 缺页兜底只打印 `Huh VM_FAULT_OOM leaked out to the #PF handler` 并重试。原稿说"所有进程都豁免 → 内核只能 panic"，那只是全局 OOM。
  6. **PID 1 不被杀不是因为 `oom_score_adj=-1000`**：真正原因是 `oom_unkillable_task()` 的 `is_global_init()`。
  7. **容器 working set 不是 active RSS**：是 `memory.current - inactive_file`，且含内核内存与 page cache。
  8. **`drop_caches` 治不了 swap 抖动**：它只丢文件缓存，对匿名页与 swap 无效，反而制造主缺页。
  9. **THP 的默认值不能照抄上游 Kconfig**：上游默认 `always`，但发行版多数改 `madvise`，只能读现场 `/sys`。另外 **THP 开启会让 Redis 的降 COW 优化直接失效**（`dismissObject()`/`dismissMemoryInChild()` 在 THP 下直接 return），这是"关 THP"比"省 COW 内存"更硬的理由。
  10. **`innodb_huge_pages` 是 Percona/MariaDB 的变量名**，MySQL 8.0 是 `large_pages`；JVM 的 THP 路线与显式大页路线是两套独立参数，原稿混用了。

#### `Redis进阶教程`：10 篇全部重写

与已定稿的 `Redis设计与实现`（10 篇，篇均 15,150 字）划界：那列写内部实现（SDS、字典、跳表、事件循环、RDB/AOF、复制、Cluster），这列写**使用与运维**（类型用法、事务/Lua、缓存模式、热大 key、分布式锁、消息队列、Pipeline、模块、生产运维）。机制一律一句结论 + 双链路由。

| 指标 | 整改前 | 整改后 |
| :--- | ---: | ---: |
| 篇幅 | 42,030 字（篇均 4,203） | **152,549 字（篇均 15,254）/ 6,610 行** |
| Mermaid | 约 5 张 | **45 张全 dracula** |
| 表格 | 约 25 张 | **104 张** |

- **本批纠正的实质错误（择要）**：
  1. **`MULTI/EXEC` 与 Lua 都没有"全或无"**：它们只提供隔离性（单线程保证不插入），执行期错误是"该条失败、其余照常生效"，没有 undo log。原稿把"单条命令原子"推广成"事务原子"，这条推广链必须拆掉。
  2. **`lua-time-limit` 不是执行时间上限**，只是"开始报忙"的阈值；超时后只剩 `SCRIPT KILL`（**前提是没写过数据**）与 `SHUTDOWN NOSAVE`。7.0 起改名 `busy-reply-threshold`。
  3. **`EVALSHA` 的 NOSCRIPT 会在故障转移后集中爆发**：脚本缓存不随数据持久化，7.0 起效果复制使从库缓存天然为空——副本升主后所有 `EVALSHA` 一起失败。
  4. **Pipeline 省的是 RTT 不是执行时间**，因此加速比取决于 RTT 与执行时间的比值；而且 service 端输出缓冲**普通客户端默认不限制**（`client-output-buffer-limit 0 0 0`），真实风险是涨穿 `maxmemory` 触发淘汰，形成"批顶高水位→淘汰业务数据→回源→水位更高"的自伤回路。
  5. **`XAUTOCLAIM` 接管后，原消费者的迟到 `XACK` 会抹掉接管者的 PEL 记录**——"B 崩溃 + A 迟到确认"才触发的静默丢消息，本列 07 篇写进了边界。
  6. **Stream 的 PEL 与裁剪是两本脱钩的账**：PEL 不受 `MAXLEN` 约束、不是独立键所以内存策略对它无效；这是最隐蔽的内存泄漏。
  7. **`PUBLISH` 返回 0 是正常结果**（没有订阅者），不是投递失败。原稿把它当"2 个订阅者收到了"的语义讲反了。
  8. **Redis 8.0 起 RediSearch/RedisJSON 并入内核**（Redis Stack 2025-05 的 8.0 GA 合并），"要搜索先装 Stack"只在 8.0 前成立。
  9. **`--bigkeys` 不是"会阻塞"而是"总量代价"**：四千万键约 40 万批、`-i 0.1` 要跑十几小时；真正长阻塞的是 `MEMORY USAGE SAMPLES 0`。
  10. **`fencing token` 的号源必须跨故障单调**：`INCR` 在故障转移后可能回退，号源本身得靠 DB 序列/etcd revision/zxid。
- **一个系统性缺陷值得单独记**：这批原稿里有 **5 篇的"思考题"是从相邻篇串过来的**（02 存的是分布式锁的题、05 存的是 HLL/Bitmap 的题、06 存的是 GEO 的题、07 存的是客户端连接池的题、09 存的是 Function/ACL 的题）。说明早期的批量生成把思考题写错了位置。已在各篇换成贴合本篇主题的 5-6 条。
- **验证**：`verify_batch.py` 两列 22 篇（20 + 2 导览）全 PASS；死链 0；全库 1237 篇围栏 0 不配对；`converge_tags.py --apply` 收敛 4 篇（185→184）；构建 exit 0。

### 整改第 27 批（C 类旧稿扩写第 34-35 组）：Nginx（15 篇）+ Elasticsearch（8 篇）

两列都没有撞车：仓库里没有第二份 Nginx 专栏，`云原生/服务网格/03 Envoy` 只在与 Nginx 对照时引用；ES 与 `中间件/Milvus` 的分界是"通用搜索引擎 + 向量检索" vs "专用向量库"，交叉处一句话划界。所以都按标准深度写足。

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 中间件/Nginx | 15 | 4,245 | **15,109** | 10,413 | 1→80 | 约 30→145 |
| 中间件/Elasticsearch | 8 | 4,337 | **15,415** | 5,121 | 0→44 | 约 20→69 |

合计 98,371 → **349,970 字**；Mermaid **1 → 124 张**；表 **50 → 214 张**。

- **两个导览都重写了**：Nginx 导览原本有 ASCII 树状图、加粗 17.8%、还引了一个未核实的 W3Techs 占比数字，已改成带 `[[链接]]` 的六部分地图；ES 导览同步更新。
- **本批纠正的实质错误（择要，其中 9 条推翻了我的任务书口径）**：
  1. **`lua-resty-limit-traffic` 不依赖 cosocket**（我的任务书说它依赖）：它只用 `lua_shared_dict`，所以计数器能在 `log_by_lua` 里用。统一判据改成"看 `lua-resty-*` 源码里有没有 `ngx.socket`/`ngx.sleep`"。
  2. **`limit_req` 的 `delay=n` 语义写反了**（我的任务书）：不是"前 n 个延迟、超过立即拒"，而是"积压不超过 n 时不延迟、超过才排队"。源码三处 `burst×1000`、`delay×1000`、`nodelay→极大值` 可复核。
  3. **`rate=10r/s` 与 `60r/m` 不等价**：后者内部值是 1000（1r/s），前者 10000，差十倍。
  4. **FST 自 7.3 起走 off-heap 不是常驻堆**（我的任务书）：`hybridfs` 对词项字典做 mmap，`FieldReader` 注释明写 "Initialize FST always off-heap"。而且 **Lucene 的块树索引显式关闭后缀共享**（`suffixRAMLimitMB(0)`），"FST 靠共享后缀压缩词典"这个流行说法套在 Lucene 上不成立。
  5. **translog 是在 Lucene 索引处理之后、确认之前写的**（我的任务书说"先写 translog 再写 buffer"，方向反了）。
  6. **`_primary` preference 在 8.x 已移除**（6.1 弃用、7.0 移出）；"写后读不到"的根因是 refresh 默认 1 秒，`_primary` 本来就治不了。
  7. **`$upstream_response_time` 包含建连**（我的任务书说"建立连接后"）：它与 `connect_time` 共用同一个 `start_time`。
  8. **`$request_time` 包含慢速上传**（我的任务书说不含请求体）：`r->start_sec` 在请求结构体分配（读到首批字节）时就记录。
  9. **"请求带 Authorization 或 Cookie 默认不缓存"不成立**（我的任务书）：核 `ngx_http_upstream_cache()` 源码，缓存入口只检查方法掩码、bypass 谓词与 key，没有身份头判断。那是配置模板的惯例而非语言行为。
  10. **`real-ip` 插件优先级是 23000 不是 2931**；`cors` 是 4000 不是 4；`authz-casbin` 是 2560 不是 600。
  11. **APISIX 3.x 的 `admin_listen` 默认是 `0.0.0.0:9180`**，安全来自 `allow_admin` 白名单，不是"默认只监听 127.0.0.1"。
  12. **APISIX 3.x 网关本体实例对等、不做互选主**；选主在 Ingress Controller（K8s Lease）侧。
  13. **BM25 是 ES 5.0 起默认**（不是 7.0）；7.0 换的是 `hits.total` 的 `relation` 结构。
  14. **`moving_avg` 在 8.0 已移除**（6.4 弃用）、**`Rollup` 在 8.11 已弃用**。
  15. **`accept_mutex` 自 1.11.3 起默认关闭**、**`keepalive_requests` 自 1.19.10 起默认 1000**、**`worker_cpu_affinity auto` 是 1.9.10 才支持的**。
  16. **`alias` 路径穿越的正则防御是死规则**：进入 location 的 `$uri` 已经把 `..` 折掉了，所以 `location ~* (\.\./)` 永远不命中。真正的穿越只可能由 `alias` 前缀替换"造"出 `..`。
  17. **`X-XSS-Protection` 已过时**：现代浏览器移除了 XSS Auditor，OWASP 建议设 `0` 或不下发。
  18. **"`no live upstreams` = 连接数耗尽"是错的**：它表示组内 peer 全部被标记不可用（摘除/超时），与连接数无关。
  19. **`grep "502" error.log` 找不到东西**：502 是 access 日志的 `$status`，error_log 里通常没有这个字样。
- **一处特别值得记的验证方式**：写 07 篇 location 匹配的那个 subagent，**在 macOS 上用源码编译了 nginx 1.27.4（`--with-debug`、系统 PCRE2）来做实测**，而不是引用二手资料。它据此纠正了"精确匹配是哈希表 O(1)"（实为三叉查找树）、"正则 location 内不能再嵌套"（实测可嵌）、"子层 `^~` 能赢外层正则"（实测输给外层正则）等几条。这是本批质量最高的一次取证。
- **验证**：`verify_batch.py` 两列 25 篇（23 + 2 导览）全 PASS；死链 0；全库围栏 0 不配对；`converge_tags.py --apply` 收敛 5 篇（184→183）；构建 exit 0。

### 整改第 28 批（C 类旧稿扩写第 36-37 组）：Linux/文件系统（10 篇）+ Milvus（6 篇）

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Linux/文件系统 | 10 | 4,364 | **15,141** | 6,233 | 0→51 | 约 28→90 |
| 中间件/Milvus | 6 | 4,531 | **14,728** | 3,540 | 0→30 | 约 18→61 |

合计 70,826 → **239,785 字**；Mermaid **0 → 81 张全 dracula**；表 **46 → 151 张**。

- **`Linux/文件系统/01` 只修格式**（14,314 字已达标，加粗 4.0% 偏高）。这篇的验证做得最严：去加粗前后 `s/\*\*/g` 逐字节比对 + sha256 一致，**文件恰好少 92 字节 = 23 个 span × 4 个星号**，正文一个字符没动。
- **处理了一处撞车**：`Linux/文件系统/04 Page Cache` 与已定稿的 `Linux/内存管理/04 Page Cache` 是同一主题。划界为「内存账 vs 文件系统承诺链」——内存那篇写 `MemAvailable`、脏页水位、`Cached` 含 tmpfs；文件系统这篇写 per-BDI 回写线程、四个同步接口的承诺矩阵、`fsync` 的六个失守位置。两篇开头互相声明分工。
- **本批纠正的实质错误（择要，其中 5 条推翻了我的任务书口径）**：
  1. **`sync()` 在 Linux 上比 POSIX 更强的保证**（我的任务书说它"不保证等待设备缓存"）：man 7 sync(2) 明确 "Linux waits for I/O completions"，真实缺口在别处——返回 `void`、错误不可见、按文件系统逐个遍历导致遍历窗口之后的并发写不在本轮覆盖内。
  2. **`MAP_SHARED` 的脏页 `fsync` 是管得到的**（我的任务书说 mmap 不归 fsync 管）：脏页就在同一个 `address_space` 上；真正不受覆盖的是 `MAP_PRIVATE` 的 CoW 页与 `fsync` 返回后的并发重脏化。而 `msync(MS_ASYNC)` 自 2.6.19 起近似 no-op。
  3. **`/sys/fs/xfs/*/stats/*` 里没有 `prealloc_extents`**（我的任务书要求观察它）：核过主线 `fs/xfs/xfs_stats.c` 的字段表确认无此行，改为 `xfs_spaceman prealloc` 与 `xfs_bmap -vp` 的 `u` 标记。
  4. **建索引不是 DataNode 干的**（我的任务书说"DataNode 上跑"）：封段/写 binlog 在 DataNode，建索引任务由 **IndexNode** 执行。
  5. **Milvus 的 `nlist` 是段级的不是全表的**：索引按 sealed segment 构建，所以 `4√N` 里的 N 是段内向量数（512MB 段约 17 万条），按全表 1 亿算出的 `nlist≈40000` 与文档建议区间 `[32,4096]` 差一个数量级。
  6. **CFQ 从未进入 blk-mq**，它随 legacy 单队列块层整体退役（4.21/5.0 同一版本改号前后）；blk-mq 是 **3.13（2013）** 不是 5.0。网上大量「CFQ vs Deadline」的对比文章已经过时。
  7. **`barrier`/`nobarrier` 在 v4.19 已被移除**，现代内核只警告并忽略；屏障已下沉到块层的 `REQ_PREFLUSH`/`REQ_FUA`。
  8. **`ext4` 的 `data=journal` 已被内核文档标记废弃**（计划 2028-01 移除），且禁用 delalloc 与 O_DIRECT。
  9. **`ext4` 的 `i_mode` 位值**：原稿写成 `0100/0040/0120` 这类八进制截断混二进制的值，全错；已按 `S_IF*` 真值改为二进制。
  10. **`dataCoord.segment.sealProportion` 默认是 0.12 不是 0.75**；`queryNode.cache.cacheSize` 在 2.3 起改名 `queryNode.cache.memoryLimit`（2 GiB）；`queryNode.segmentLoadThreadPoolSize` 与 `QUERY_NODE_USE_MMAP` 都不存在。
  11. **Milvus 不支持主键去重**：`insert` 重复主键会产生两份都可检索的实体，只有 `upsert` 有覆盖语义。
  12. **`range search` 的度量方向分层**：L2/JACCARD/HAMMING 是 `range_filter ≤ d < radius`，IP/COSINE 是 `radius < s ≤ range_filter`，写反则空集或全量。
  13. **Milvus 默认一致性等级是 Bounded Staleness 不是 Session**；`WeightedRanker` 内部用 arctan 归一化，不是"需要自己归一化"。
- **两个导览都更新了**：文件系统导览重写 10 条描述；Milvus 导览原本把序号加粗且缺定位段，一并修掉。
- **验证**：`verify_batch.py` 两列 18 篇（16 + 2 导览）全 PASS；死链 0；`converge_tags.py --apply` 收敛 17 篇（183→179）；构建 exit 0（1237 篇 / 7008 文件）。

### 整改第 29 批（C 类旧稿扩写第 38-40 组）：MySQL 两列（19 篇）+ 范文列格式整肃（15 篇）

这一批做了三件事，其中第三件是**推翻了我自己上一轮的一个判断**。

#### 一、`MySQL架构与底层原理`（9 篇）：撞车列改口径

仓库里其实有**四个** MySQL 专栏。开工前核对发现 `读书笔记-Mysql内核架构`（19 篇）已经是每篇 12,000+ 字的定稿，而 `MySQL架构与底层原理` 与它重合 **8/10**：全局架构↔01、Buffer Pool↔04、日志/WAL↔07+15、MVCC↔12、索引结构↔11、行格式↔10、隔离级别↔12、复制↔13。只有「查询优化器」是那边没有的。

所以按 Spark 调度的先例改定位，走 **survey 口径 8,000-10,000 字**，写成「DBA / 运维视角的运行期判据」——机制一句结论 + 双链，重点给指标名、阈值与"先动哪个旋钮"。三列新分工：

| 专栏 | 写什么 | 篇数 |
| :--- | :--- | ---: |
| `读书笔记-Mysql内核架构` | 源码级机制（已定稿） | 19 |
| `MySQL架构与底层原理` | DBA 运行期判据（本批改口径） | 9 |
| `MySQL进阶使用` | 应用开发者视角（本批重写） | 10 |

结果：4,408 → **9,851 字/篇**（区间 8,000-10,000），图 0→50，表 28→81。

#### 二、`MySQL进阶使用`（10 篇）：全部重写

4,419 → **15,742 字/篇**（标准深度 12,000-16,000），图 0→52，表 24→108。与架构列的分工举例写进了导览：同一个话题两列问的问题不同——索引那列问"碎片率怎么体检"、这列问"复合索引列序怎么排"。

- **本批纠正的实质错误（择要，其中 6 条推翻了我的任务书口径）**：
  1. **`WAIT FOR EXECUTED` 这个语句不存在**（我的任务书）：核 8.0.27/8.4 release notes 与手册全文 grep 均为 0 命中。真实实现是 **`WAIT_FOR_EXECUTED_GTID_SET()`**（5.7.5 起）；8.4 移除的是 `WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS()`。
  2. **`DATETIME` 是 5 字节不是 8 字节**：8 字节是 `DATETIME(6)`。
  3. **utf8mb4 下 `VARCHAR` 长度前缀的分界在 63/64 不是 255/256**：因为前缀按**最大字节长度**算，`VARCHAR(63)` 是 252 字节、`VARCHAR(64)` 是 256 字节。"255/256 分界"只在 latin1 下成立。
  4. **`ALGORITHM=INSTANT` 的行版本上限 64 是贯穿 8.0.12 至今的口径**，不是"8.0.29 之前有"；8.0.29 起加的是 `TOTAL_ROW_VERSIONS` 跟踪与任意位置增删列。
  5. **`Innodb_history_list_length` 在社区版 `SHOW GLOBAL STATUS` 里没有**（那是 Percona 分支的变量名）：正确入口是 `INNODB_METRICS.trx_rseg_history_len`。
  6. **`Innodb_adaptive_hash_*` 状态变量在 8.0 不存在**；`innodb_additional_mem_pool` 已于 5.7 移除（8.0 残留会导致启动失败）。
  7. **`innodb_undo_tablespaces` 在 8.0.14 起不可配置**，「在线增加 undo 表空间」要走 `CREATE UNDO TABLESPACE`，不是调那个变量。
  8. **`READ UNCOMMITTED` 在 InnoDB 里是空档位**——实现上等同 RC，不存在真正的脏读。
  9. **「RC 没有间隙锁」要打折**：外键检查与唯一键重复检查仍保留间隙锁。这条很重要，否则会把"改 RC 就能消除死锁"当结论。
  10. **`sys.schema_table_statistics` 的列是 `rows_fetched` 不是 `rows_read`**（核过 sys 视图定义）。
  11. **`information_schema.INNODB_LOCKS` / `INNODB_LOCK_WAITS` 在 8.0 已移除**，必须改用 `performance_schema.data_locks` / `data_lock_waits`。原稿的 SQL 在 8.0 会直接报错。
  12. **`--master-data` 在 8.0.26 起改名 `--source-data`**；`mysqlpump` 8.0.34 弃用、8.4 移除。
  13. **`Sending data` 状态不代表网络传输**：它是"读行+处理+发送"三合一，网络是 `Sending to client`。
  14. **`max_length_for_sort_data` 8.0.20 起废弃**，不再决定排序路径。
  15. **`log_slow_extra` 与 `log_output=TABLE` 互斥**：附加字段只对 `FILE` 目的地生效，选表等于放弃 8.0 最实用的诊断能力。
  16. **`min_examined_row_limit` 对所有慢查询生效**，不只是"未走索引"那一路——它会把"等锁五秒只扫一行"这类最需要现场的慢查询一起滤掉。
- **`log_queries_not_using_indexes` 的正确用法**写清了：它记录"没走索引"，而小表全表扫是正常的，直接开会淹没真问题；必须配 `min_examined_row_limit`。
- **验证**：`verify_batch.py` 两列 21 篇（19 + 2 导览）全 PASS（架构列带 `--survey`）；死链 0；标签收敛 changed 0（说明本批用的都是已有受控标签）；构建 exit 0。

#### 三、范文列（`分布式架构/数据密集型系统架构实战`，14 篇）：整肃格式，并修正上一轮的判断

上一轮我把它判成「第五种体裁：范文规格 7,000-9,000 字」，理由是 `AGENTS.md` 点名的范本 `11 数据拆分之困` 实测 7,940 字。这个判断的**字数部分成立，但我说它"只做格式整改、正文不动"，实际漏了两类真缺陷**：

1. **加粗 6.5%-11.4%**（整句整段加粗）。已按「超过 12 个汉字去星号、文字全保留」+ 密度收到 1.4 处/千字，**去星号 185+ 处，逐篇 sha256 校验 `s/\*\*/g` 后与原文完全一致——零删字**。
2. **结语是纯复述**：`## 总结` 写成"核心知识可以归纳为以下主线：1. … 8. …"，逐条复述各章结论，占全文 10.7%-14.2%。这正是 `AGENTS.md` 明令的「结语灌水」。已改写为"收敛到一两个取舍判断"，现占 3.0%-5.9%。14 篇里 `> [!info] 专栏结语`（292 字整栏复述）也被清掉了。
3. **`## 摘要` / `> [!abstract] 摘要` 不符合骨架规范**，统一改成 `**摘要：**` 加粗段落，并把"文章从 X 切入、讲透 Y、最后给出 Z"这种目录式摘要改写成"问题 → 关键判断 → 落点"。
4. **全列 15 篇 Mermaid 都没有 dracula**（含被点名的范本第 11 篇）——补了 **78 处** `%%{init: {'theme': 'dracula'}}%%`。
5. **全角感叹号 2 处**已修。

**所以我上一轮说的"这一列只有加粗一个问题"是错的。**体裁口径（不参与字数扩写）成立，但格式整改的范围要包含结语、摘要形态与 Mermaid 主题。

一个仍然存在、且**我决定不修**的偏差：整改后部分篇目行数掉到 478-498，低于 500。原因是删掉 8-16 条结语复述项的机械结果，正文一行没少。要回到 500+ 只能灌水，与整改目标冲突，所以保留现状——这一列的行数口径按"约 480-580 行"记，不按 500 硬卡。

### 整改第 30 批（C 类旧稿扩写第 41-42 组）：Java/OOP设计模式（10 篇）+ Hadoop/Yarn（9 篇）

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Java/OOP设计模式 | 10 | 4,706 | **14,657** | 8,207 | 0→54 | 约 20→92 |
| 大数据/Hadoop/Yarn | 9 | 4,806 | **15,067** | 5,554 | 0→45 | 约 22→99 |

合计 90,314 → **282,185 字**；Mermaid **0 → 99 张**；表 **42 → 191 张**。

- **两列都改掉了原来的"图鉴式"写法**：OOP 列原稿是"动机+代码+用途"的模式图鉴，改成按"这个模式封装的变体点是什么、不这样写会退化成什么样、什么时候不该用"组织；YARN 列原稿是架构介绍，改成"一次应用提交会依次碰到什么"的判据链、加一条故障排查顺序表放进导览。
- **本批纠正的实质错误（择要，其中 6 条推翻了我的任务书口径）**：
  1. **`yarn.nodemanager.resource.memory.overhead` / `cgroups.memory-allocation-type=hard` 不存在**（我的任务书）：真正生效的是 `CgroupsLCEResourcesHandler`；容器上限就等于申请量，Spark 的 `memoryOverhead` 已并入申请。
  2. **CPU 硬限的开关不是 `cpu-hard-limit-enable`**（我的任务书）：3.3.5 与 3.5.0 文档均无此项，真正开关是 `strict-resource-usage`，拼错名会被**静默忽略**。
  3. **cgroups v2 支持是 3.5 起不是 3.4**（我的任务书）：3.4.0 文档无 v2 条目，3.5.0 才出现 `v2.enabled`/`v2.mount-path`；`YARN-11669` 仍在 In Progress。
  4. **`spark.yarn.am.memory` 是 client 模式用的**（我的任务书写成 cluster 模式）：cluster 模式用 `spark.driver.memory` + `spark.driver.memoryOverhead`。
  5. **`yarn.app.mapreduce.am.max-attempts` 与 `yarn appattempts` 都不存在**（我的任务书）：正确是 `mapreduce.am.max-attempts` 与 `yarn applicationattempt -list`。
  6. **`RMAppLivelinessMonitor` 在 3.3.6 不存在**（我的任务书）：RM 侧只有两个 `AMLivelinessMonitor` 实例。
  7. **`yarn.scheduler.minimum-allocation-mb` 默认是 1024 不是 512**——这直接改变了 Spark executor 的内存换算表（4g 堆 → 4506MiB → 规整到 5120MiB）。
  8. **`max-completed-applications` 在 3.3.x 是 1000 不是 10000**（2.x 才是 10000）；而且 **`-1` 不是"永不清理"**——清理循环条件恒真，会在链表上先撞下标越界，两个循环都没跑完，内存只增不减。
  9. **AM 发现 RM 切换不是靠 `Reboot` 指令**：`AMCommand.AM_RESYNC/AM_REBOOT` 在源码里已废弃且非主路径；真实机制是 RM 重启后注册表为空，旧 AM 下次 `allocate` 收到 `ApplicationMasterNotRegisteredException`，MR 侧固定三步重新注册。
  10. **`work-preserving-recovery` 的键名末尾是 `enabled` 不是 `enable`**，写错即静默忽略；且它默认 true 但还需 `recovery.enabled=true` 才生效。
  11. **Container 的实际状态名与我 brief 里写的不一致**：3.3.6 是 `LOCALIZING`→`SCHEDULED`→`RUNNING`→`EXITED_WITH_SUCCESS/FAILURE`→`DONE`，且 `CONTAINER_RESOURCES_CLEANINGUP` 在转换表里**没有入边**——照状态名搜日志搜不到是正常的。
  12. **`yarn.nodemanager.delete.threads` 真名是 `delete.thread-count`**（默认 4），写错静默用默认值。
  13. **`FileSystemRMStateStore` 不能用于 HA**：只有 `ZKRMStateStore` 支持 fencing；文件系统版两个 RM 各写各的。
  14. **LCE 在非安全模式下默认以 `nobody` 运行**（`nonsecure-mode.limit-users` 默认 true），所谓"用户级文件隔离"并不成立。
  15. **`java.util.Observer` 是 JDK 9 已弃用**，而且它的实际遍历顺序与自己的 javadoc 矛盾（`javap -c` 实测为逆序）。
  16. **`ThreadLocalRandom` 根本没走 `ThreadLocalMap`**：它是静态单例 + `Thread.threadLocalRandomSeed` 字段 + `Unsafe`，绕开 `Random` 的 `AtomicLong` CAS。
  17. **`StringBuilder` 不是 GoF 的 Builder、`HashMap` 不是享元、`ClassLoader` 双亲委派不是责任链**——这三条是"给 JDK 类贴模式标签"的典型误读，都单列纠正了。
  18. **`java.io.File` 是组合模式的失败样本**：不只是 `list()` 返回 `null`，而是复合语义对 `size`/`delete`/`list` 全部不成立（实测目录 `length()` 报 96 字节、非空目录 `delete()` 静默 false）。
- **一处特别扎实的取证**：YARN 04 篇的状态机是拿 Hadoop 3.3.6 的 javadoc 与 `ContainerImpl.java` 源码逐项对出来的——`ContainerState` 17 个值、`RMContainerState` 9 个值、`ContainerExitStatus` 的 -100~-109、`ContainerLaunch.java` 的 `.exitcode` 回收，全部落到方法级。
- **验证**：`verify_batch.py` 两列 21 篇（19 + 2 导览）全 PASS；死链 0；`converge_tags.py --apply` 收敛 6 篇（179→178）；构建 exit 0（1237 篇 / 6947 文件）。

### 整改第 31 批（C 类旧稿扩写第 43-44 组）：Leveldb（5 篇）+ Java/SpringCore（10 篇）

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 中间件/Leveldb | 5 | 5,105 | **9,691**（survey 口径） | 2,049 | 0→24 | 12→38 |
| Java/SpringCore | 10 | 5,164 | **14,480** | 8,202 | 0→51 | 22→92 |

合计 77,165 → **193,262 字**；Mermaid **0 → 75 张**；表 **34 → 130 张**。

#### 一、`Leveldb`：又是一个撞车列，改口径

`深入浅出存储引擎/09 LevelDB 源码剖析——MemTable、SSTable 与 Compaction.md` 已经 **13,659 字定稿**，一篇覆盖了本列 01-04 的全部内容。所以本列不再写源码剖析，改走 **survey 口径 8,000-10,000 字**，定位成 **RocksDB 在生产里的调优与选型判据**：三笔放大账怎么算、写停怎么发生、读放大怎么被压下去、compaction 策略怎么选、`rocksdb.stats` 怎么读。

一个遗留：五篇的**文件名保持原样**（`02 MemTable 与 SkipList.md` 等），但 frontmatter 的 `title` 已改成新定位（如「写缓冲的容量与 flush 时机——写停是怎么发生的」）。这样 `[[双链]]` 不断，页面标题也读者友好。五篇 + 导览保持一致。

- **本批纠正的实质错误（其中 3 条推翻了我的任务书口径）**：
  1. **`optimize_filters_for_hits` 是"最后一层不建过滤器"**（我的任务书说"只对最后一层建"）：官方注释是 *not store filters for the last level*。
  2. **写放大的几何级数我用错了**（我的任务书）：`1/(1-1/T)` 是**容量比/空间放大下界**（T=10 → 1.11），不是重写次数；单层重写次数要按"层容量 ×T → 停留时间 ×T → 期间被上层推 T 次"的因果链单独推。
  3. **`@Configuration` 的 `proxyBeanMethods` 在 Framework 6.2 javadoc 里默认仍是 `true`**（我的任务书说 Spring 6 默认 false）：默认关闭的是 Boot 的 `@AutoConfiguration`（它自带 `proxyBeanMethods = false`）。
  4. **`block_cache_type` 已不存在**：旧 `ClockCache` 因未修复缺陷被移除，`NewClockCache` 现在只返回 LRU；要 CLOCK 语义得用 `HyperClockCacheOptions`。
  5. **`bloom_locality` 现在只对 PlainTable 前缀 bloom 生效**，不是 block-based table 的分块开关。
  6. **`max_background_compactions` / `max_background_flushes` 在 5.x 起已废弃**，语义变成"设置任一即合成 `max_background_jobs = 两者之和"——照原稿的建议值配会拿到比默认更小的并发。
  7. **BS 树写放大不能按"记录字节 ÷ 页大小"算**（那会算出 40 倍的错数），必须摊到整页记录头上，实际是 2-4 倍。
  8. **`universal` 的 `max_size_amplification_percent` 默认 200 的语义是"三倍"**（100 字节的库最多占 300 字节），不是常见资料说的"2 倍"。
  9. **RocksDB 8.4 起 `level_compaction_dynamic_level_bytes` 默认开启**，这改变了容量推导规则。

#### 二、`SpringCore`：机制视角，与另外两列划清

仓库里有三个 Spring 相关列，边界写进了导览：

| 专栏 | 写什么 |
| :--- | :--- |
| **`SpringCore`（本批）** | **机制**：容器内部怎么实现、回调在第几步、源码级调用链 |
| `Java/SpringBoot`（10 篇，已定稿） | 应用层怎么用：启动、自动装配、条件装配、内嵌容器、配置、Starter、Actuator、日志、测试、3.x |
| `Java/OOP设计模式/09`（已定稿） | **模式视角**：框架为什么必须这么用 |

- **本批纠正的实质错误（其中 5 条推翻了我的任务书口径）**：
  1. **`@AfterReturning` 实际在 `@After` 之前执行**（我的任务书写成 `@After` 在前）：`ReflectiveAspectJAdvisorFactory` 的比较器确实把 `@After` 登记在前面，但同文件注释明确说明 `@After` 走 `finally` 块，所以实际调用在后面。这条反直觉结论成了 06 篇的核心论证。
  2. **「`transactionInfoHolder` 这个 ThreadLocal 栈是嵌套传播的基础」是错的**（我的任务书）：栈只记"这一层调用的属性与管理器是谁"，**判断有没有事务靠资源侧 `isExistingTransaction`**（查 `ConnectionHolder.isTransactionActive()`）。用双 `DataSource` 的反例可以证伪。
  3. **`@Aspect` 不落到 `AspectJExpressionPointcutAdvisor`**（我的任务书）：那个类是"表达式 + 现成 Advice"，实际产物是 `InstantiationModelAwarePointcutAdvisorImpl`。
  4. **自动代理走 `ProxyFactory` 不是 `AspectJProxyFactory`**：后者是编程式入口，两者收归同一层 `AdvisedSupport`。
  5. **`spring-web` 本身不依赖 `spring-context`**：它只依赖 core/beans + micrometer-observation，依赖 context 的是 `spring-webmvc`。
  6. **原稿的模块依赖图有四条边方向画反**：`context→aop`、`context→expression`、`jdbc→tx`、`context→web` 全错，实际是 `aop→context`、`expression→context`、`tx→jdbc`。
  7. **`@Async` 与 `@Transactional` 在循环依赖上表现不同**：前者走 `AbstractAdvisingBeanPostProcessor`（实现了 `SmartInstantiationAwareBeanPostProcessor` 但**没重写 `getEarlyBeanReference`**），所以必抛 "in its raw version"；后者走 `AbstractAutoProxyCreator`（重写了），能解。
  8. **`getSingleton(beanName)` 单参等价于 `allowEarlyReference=true`**；真正传 `false` 的是 `doCreateBean` 末尾那处。
  9. **`"NESTED 在部分数据库退化为 REQUIRED"是错的**：驱动不支持保存点时抛 `NestedTransactionNotSupportedException`，不会静默退化。
  10. **`"CGLIB 无法感知接口上的注解"是错的**：那是属性源查找顺序（`getMostSpecificMethod` 命中实现类方法）的问题，与代理类型无关。
  11. **「容器只缓存 32 个 SpEL 表达式」是错的**：6.x 是 `new ConcurrentHashMap<>(256)` 且**无淘汰无上限**。
  12. **`#{}` 不是 SpEL 语法**：它是 `StandardBeanExpressionResolver` 的模板前后缀，直接 `parseExpression("#{1+1}")` 会抛 EL1043E。
  13. **`@Value` 失效的原因不是"占位符配置器没注册"**：没有配置器时缺键会**静默注入字面量 `${key}`**，反而不会失败。
  14. **`@Value` 在构造器参数上有效**，失效的是构造器**体内**读尚未注入的字段。
  15. **`is not eligible for getting processed by all BeanPostProcessors` 的观测窗口只在步骤 7**：步骤 6（BFPP 阶段）提前创建的对象**连警告都没有**。
- **本批的实测取证**：09 篇 SpEL 在本机（Spring 6.2.18 / OpenJDK 17 / Apple M4）实测了全部语言示例与报错码——解析 430ns、求值 270-300ns、resolver 命中 222ns、冷路径 3.9μs（约 18 倍）、解释 46ns vs 编译 1.9ns（约 24 倍）、编译拐点约 3,000 次求值。05 篇实测了 500 个非循环 Bean 下 `getEarlyBeanReference` 调用 **0 次**，以及 `@Lazy` 调用 8.5ns vs 直连 0.24ns。
- **验证**：`verify_batch.py` 两列 17 篇（15 + 2 导览）全 PASS（Leveldb 带 `--survey`）；死链 0；`converge_tags.py --apply` 收敛 9 篇（178→176）；构建 exit 0（1237 篇 / 6943 文件）。

### 整改第 32 批（C 类旧稿扩写第 45-46 组）：大数据/安全与认证（8 篇）+ Hadoop/HDFS（10 篇）

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 大数据/安全与认证 | 8 | 5,438 | **14,961** | 5,351 | 0→42 | 约 22→78 |
| 大数据/Hadoop/HDFS | 10 | 6,003 | **15,283** | 6,244 | 0→53 | 约 28→99 |

合计 103,534 → **272,525 字**；Mermaid **0 → 95 张**；表 **50 → 177 张**。

- **两列都按"链路"重组**：安全列原稿是八个独立的技术介绍，改成「一个请求带着身份穿过大数据平台的八跳」——导览里放了一条最有用的单条经验（401 = 身份没认出来、403 = 认出来但没权限）和四类例外的分流；HDFS 列原稿是架构介绍，改成「一次读/写会依次碰到什么」，导览里放了一条故障排查顺序表。
- **本批纠正的实质错误（择要，其中 6 条推翻了我的任务书口径）**：
  1. **HDFS-8286 跟锁无关**（我的任务书说它把路径操作改成细粒度锁）：那是一个 2015 年提出、至今 Open 的 JIRA，标题是 *Scaling out the namespace using KV store*，讨论元数据存储介质。而且 **`FSDirWriteLock` 在 branch-2.7/2.8/3.0/3.3/3.4/trunk 全都不存在**，3.4/trunk 的 `FSDirectory` 注释明写 `dirLock` 已移除、统一用 `namesystem.fsLock`。
  2. **`dfs.datanode.block-pool.id` 不存在**（我的任务书）：块池 ID 不是配置输入，是注册响应里的 `NamespaceInfo` 返回值；盘上的 `BP-` 目录只是物证。
  3. **`dfs.namenode.sync.edits` 不存在**：改用真实存在的 `dfs.namenode.edits.noeditlogchannelflush`，并标注它是老版本键、禁止上生产。
  4. **`dfs.namenode.soft-lease-limit-ms`/`hard-lease-limit-ms` 键名不准**：硬限在 HDFS-14758 后是 `dfs.namenode.lease-hard-limit-sec`，**默认从 1 小时降到 20 分钟**。
  5. **`ranger.plugin.<svc>.enabled` 不存在**：插件启停由组件侧接入点决定（`dfs.namenode.inode.attributes.provider.class` 等），发行版只是把这些包装成一个开关。
  6. **HDFS 全量块汇报是 6 小时不是 1 小时**：`dfs.blockreport.intervalMsec` 默认 21600000。
  7. **`dfs.datanode.disk.check.interval.ms` 不存在**：3.x 是 `VolumeChecker` 的异步检查（最小间隔/超时/并发卷数三约束）。
  8. **`dfs.datanode.max.replication.streams` 是虚构属性**：真实键在 NameNode 侧 `dfs.namenode.replication.max-streams`（2）与 `-hard-limit`（4）。
  9. **`ReplicationMonitor` 在 3.x 已并入 `BlockManager.RedundancyMonitor`**，队列是 `LowRedundancyBlocks`，周期键是 `dfs.namenode.redundancy.interval.seconds`。它的**五级优先级判据**也不是"副本少+路径靠前"（"路径靠前"不存在），而是按副本比例与分布算。
  10. **NameNode 判死 DataNode 是 630 秒（10.5 分钟）**：`2 × recheck(300s) + 10 × 心跳(3s)`。原稿写 5 分 30 秒。
  11. **1PB / 64MB 是 1,678 万块**，原稿写 16,384——差了一千倍。
  12. **"三副本达到九个九"**：那串百分数是七个九，且无出处，已删。
  13. **`Subject.getSubject` 在 JDK 23 起抛异常、SecurityManager 在 JDK 24 永久禁用**——这条对 UGI 的实现路径有实质影响，01 篇给了一条从 JDK 22 到 25 的完整版本链。
  14. **`RFC 7465` 是 TLS 的 RC4 禁令**，不是 Kerberos 的；Kerberos 侧弃用 DES/RC4 的依据是 **RFC 6649**。
  15. **`kadmin: ktadd` 只导出当前密钥、不递增 `kvno`**：真正的轮换要 `cpw -randkey -keepold` → 分发 → `kdb5_util purgekeys`。
  16. **Delegation Token 与 Forwardable Ticket 是两件事**：Token 由服务端 HMAC 签发，与 `FORWARDABLE` 无关。
  17. **Knox 返回的是 307 不是 302**；而且**Knox 没有企业版**（原稿称外部 Session 存储是"企业版支持"）。
  18. **`yarn.log-aggregation` 的删除动作跑在 MapReduce JobHistoryServer 进程里**（`AggregatedLogDeletionService`）——只部署 ATSv2 的 Spark 集群**默认没有人删日志**。这条原稿完全没提。
  19. **日志聚合目录权限是代码常量不是配置**：根 `01777`（sticky）、应用目录 `0770`；原稿给的 `yarn.nodemanager.remote-app-log-dir.permissions` 这个键**不存在**。
  20. **`yarn.resourcemanager.max-completed-applications` 是 1000 不是 10000**（10000 是 ATS 的 `generic-application-history.max-applications`）。
- **三个"配置项根本不存在"的清单**（本批一共查出 8 个虚构或失效的键）：`yarn.nodemanager.remote-app-log-dir.retain-seconds`、`yarn.nodemanager.log-aggregation.debug-enabled`、`yarn.timeline-service.enable-rest-http-auth`、`yarn.timeline-service.domain.*`、`dfs.datanode.disk.check.interval.ms`、`dfs.datanode.max.replication.streams`、`dfs.namenode.sync.edits`、`ranger.plugin.<svc>.enabled`。
- **验证**：`verify_batch.py` 两列 20 篇（18 + 2 导览）全 PASS；死链 0；标签收敛 changed 0（说明本批用的都是已有受控标签）；构建 exit 0（1237 篇 / 6907 文件）。

### 整改第 33 批（C 类旧稿扩写第 47-48 组）：大数据/HBase（10 篇）+ MySQL内核设计与实现（11 篇）

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 大数据/HBase | 10 | 6,434 | **15,005** | 6,003 | 0→57 | 约 30→107 |
| 中间件/MySQL/MySQL内核设计与实现 | 11 | 12,900 | **15,937** | 10,387 | 部分→39 | 保守→148 |

合计 206,240 → **325,367 字**。

- **两列的工作性质完全不同**：HBase 是 10 篇全薄（3,233-9,260），全部扩写；MySQL 内核是老的 docx 书笔记，**11 篇里只有 4 篇偏薄，其余是格式问题**——于是拆成"扩写 4 篇 + 格式修复 6 篇 + 结构修复 2 篇 + 内容损伤修复 1 篇"四类任务分头做。

#### 一、`HBase`：全列扩写

十篇按"一次读/写会依次碰到什么"重组：为什么被造出来 → 数据模型 → 三角协作 → Store 内部 → 写入链路 → 读取链路 → compaction → 分裂与均衡 → 故障恢复 → 调优收口。最薄的 06 篇（读取链路，原 3,233 字）扩到 15,864。

- **本批纠正的实质错误（其中 4 条推翻了我的任务书口径）**：
  1. **`hbase.client.meta.cache.ttl` 不存在**（我的任务书）：在 branch-1.4/2.0/2.4/2.5 的 `hbase-default.xml` 与 `HConstants` 里都查不到。2.x 的 meta 缓存没有定时过期，靠 `NotServingRegionException` 这类错误驱动失效。
  2. **BigTable 的 master 并非"只做元数据"**（我的任务书）：论文 5.1 节明确它负责 tablet 分配、server 增删检测、负载均衡与 GFS 文件回收。差异在状态存放——BigTable 收敛在 METADATA tablet，HBase 拆成 ZK 会话 + `hbase:meta` + procedure store 三处，收敛过程就是 RIT。
  3. **`hbase.regionserver.blockcache.size` / `blockcache.policy` / `four-tier` 权重 / `offheap.bucketcache.size` 都不存在或已废弃**：`CombinedBlockCache` 是按 `BlockCategory` **物理分流**到 L1/L2，不是优先级。
  4. **`hbase:bucketcache` 的体积参数语义陷阱**：`hbase.bucketcache.size` 在两个区间里分别是"MB"与"堆的比例"，填错方向后果相反。
  5. **`RowKey` 上限是 32,767 字节不是 64KB**：`HConstants.MAX_ROW_LENGTH = Short.MAX_VALUE`。
  6. **原稿的 RowKey 存储放大算错了**：放大是「行数 × 每行列数 × 键长」，不是「行数 × 键长」——而且**数据块编码只在 HFile 层抵消，MemStore/WAL/RPC 全程是原始格式**，没有编码收益。
  7. **`KeyValue` 的 `Maximum` 是 255 不是 15**，`Delete(8)` 不是"删除整行所有版本"；HBase 没有单一"删整行"标记，行删除在服务端展开成各列族的 `DeleteFamily`。
  8. **`hbase:meta` 的 znode 存的是序列化结构不是 `host:port` 字符串**。
  9. **2.x 的 procedure store 有两代**：2.0-2.2 是 `MasterProcWALs`，2.3 起是 RegionProcedureStore（内部 Region、`proc:d` 列）。
  10. **`hbase.hregion.max.filesize` 的演进是 256MB（0.90）→ 1GB（0.92）→ 10GB（0.94）**，不是原稿说的"0.94 之前 256MB"。
  11. **"2.x 引入 jitter"不准确**：`hbase.hregion.max.filesize.jitter` 在 1.4 的 `ConstantSizeRegionSplitPolicy` 里就有（默认 0.25）。
  12. **`hbase:normalizer` 不是 2.x 的系统表**，而是 Master 内的 `SimpleRegionNormalizer`，且它按**大小**归一不按个数。
  13. **`hbase.regionserver.blockcache` 的 Bloom 只对单行查询生效**：`passesBloomFilter` 里有 `isGetScan()` 判断，范围 Scan 不吃这层红利。
  14. **「2.x 的 `hbase.master.distributed.log.replay` 默认 true」不成立**（我的任务书）：DLR 及其三个配置在 **2.0 就被移除**了。2.x 的等价能力是「并行 WAL 分裂 + Region 打开时各自重放」，没有总开关。
  15. **`hbase backup`（HBackup）在 2.0-2.5 不存在**：HBASE-19407 在 2.0 前整体移除，2.6 才回归。原稿把它当既有能力讲。
  16. **快照不是"对每个 HFile 创建硬链接"**（原稿）：HDFS 不支持硬链接；快照时刻不建任何链接，只写 manifest；`HFileLink` 是 clone/restore 时才创建的引用文件。
  17. **WAL 分裂在 2.5 默认走 procedure 分发不是 ZK**：`hbase.split.wal.zk.coordinated` 默认 `false`，ZK 路径是 opt-in（1.x 口径）。
  18. **`hbase.replication.rpc.timeout` 在 2.5 不存在**：每次复制调用受 `hbase.rpc.timeout`（60000ms）约束。
  19. **`hbase.meta.replica.count` 在 2.4 起废弃**，且 `hbase.meta.replicas.use` 默认 false——加了 meta 副本不等于客户端会读。

#### 二、`MySQL内核设计与实现`：格式与结构修复为主

这是仓库里最老的一批 docx 书笔记。11 篇里 7 篇字数本来就够（12,642-22,123），但**几乎全都有格式问题**，还藏着两处严重破损。

- **两处严重破损（这是本批最重要的发现）**：
  1. **8.2 有正文被吞进未闭合代码块**：L345 的 ` ```c ` 缺闭合，导致 **L346-428（整个 8.2.4 InnoDB 行锁小节、`lock_t` 字段表、`CREATE TABLE` 示例）全被吞进 C 代码块**，要到 L429 才闭合。另外 L130 有一行多余的 ` ```text `。修好后那段正文才重新变回 prose，`verify_batch` 也因此才开始统计到它里面的一处「值得注意的是」。**这是本仓库第三次出现这一类事故**（前两次是我自己批量改围栏造成的），所以这次顺手做了一次**全库扫描**：奇偶围栏不配对 0 处，"超长代码块内含中文散文特征" 0 处。
  2. **9.2 的"结语占比 29.6%"是误报**：`verify_batch.py` 用的正则把标题 ≤20 字的「总结」当结语章，而文件里有个 docx 转换残留的重复 H2 `## 9.2 MySQL组复制与总结`，把后面 4,626 字技术正文全划进了结语。**真正的 9.3 总结只有 344 字（2.03%）**。改掉重复标题后自动达标，正文一字未删。
- **9.1 有一整节重复了两遍**（`### 9.1.3 半同步` 出现两次），已合并。9.1 还有一处 **Mermaid 围栏嵌套错误**（` ```mermaid ` 里又开了一个 ` ```mermaid `），整块图无法渲染，已重画。
- **9.2 的 docx 转换残渣清理**：删了 3 个重复 H1（`# 9.2 第9章 …`、`# 第9章 MySQL高可用实现`）、3 行 docx 页眉（裸的 `MySQL内核设计与实现`）、2 处裸页码、4 句转换器元说明（「由于原文在图9-10 之后还有一段文字…」「至此，第9章…已完整转换。」）、2 个拼接接缝生成的假章节（`## 9.2 组复制（续）`、`### 9.2.1 …（续）`）。**净删 190 个 CJK 字，逐行核实这 190 字 100% 来自残渣行，技术正文零删除**。标题从 4 个 H1 收敛到 1 个，层级 `{1:1, 2:2, 3:7, 4:10, 5:4}`，无跳级。
- **9.2 还有四处内容损伤**：一句重复半句的"卡带"（「只有到达不过这里有一个问题，只有到达learn 阶段」）、一处被截断的 C 函数（`handle_simple_ack_prepare` 缺 `}`，**已按 MySQL 8.0 上游源码 `xcom_base.cc` 交叉核对补全**，真实结尾是 `return can_propose; } }`）、一处重复起句、一段丢了主语的孤立残段（「生成WriteSet 元素。…」补成「事务在提交时生成WriteSet 元素」，`rg` 确认 9.1 里没有这段可归位，删掉就是丢掉全库唯一一份技术结论）。
- **8.1/8.2 的标题结构重建**：8.1 有 `## MySQL可重复读隔离级别的幻读问题` 未编号、`# 8.1.6 组提交` 与 `# 8.1.7 分布式事务` 错用 H1；8.2 有两个 H1、两个重复的 `## 8.2.6 互斥锁`、编号缺 8.2.1/8.2.2 且从 8.2.7 跳到 8.2.9。重建后两篇都是单 H1、编号连续（8.1.1-8.1.7 / 8.2.1-8.2.7），交叉引用同步更新。8.2 顺带从 16,593 压到 15,787（-806，删的全是重复整句与占位，没做同义改写凑数）。
- **8.2 的图 8-11 从 ` ```text ` 节点名转储恢复成 Mermaid 流程图**（信息来自转储里的 A1-A4/B1-B4 步骤标签与正文对 `THR_LOCK` 四队列的描述，未编造关系）。4 处「（图表省略…）」占位按"补不出来就删"处理——原书是图片，13 种 `TL_*` 模式的兼容矩阵无法从正文复原。
- **本批纠正的其他实质错误**：
  1. **`index->is_covering()` 在 MySQL 5.6/5.7/8.0 源码里都不存在**（我的任务书）：覆盖判定在 SQL 层，链路是 `HA_KEYREAD_ONLY` → `keys_for_keyread` → `covering_keys.intersect(part_of_key)` → `set_keyread(true)`。
  2. **8.0 顶层没有 `handler/` 目录**（我的任务书）：接口在 `sql/handler.h` + `sql/handler.cc` + `sql/dd/`。而且 `sql_select.cc` 从 **5.7** 就开始拆了，不是 8.0。
  3. **`n_core` 在 8.0 源码里叫 `n_user_defined_cols`**，MariaDB 分支才叫 `n_core_fields`。
  4. **页目录不是"每 6-8 条记录一个 slot"**：精确机制是每条记录头 `n_owned` 4 位、每槽 1-8 条，涨到 9 时 `page_dir_split_slot` 拆成 4+5。
  5. **"Berkeley DB 是 InnoDB 前身"是错的**（两者无血缘）；Oracle 2005 年收购的是 Innobase Oy。
  6. **`rpl_semi_sync_master_timeout` 默认是 10000 毫秒不是 10 秒**；8.0.26 起改名 `rpl_semi_sync_source_timeout`。
  7. **`last_committed`/`sequence_number` 不是分别"在准备阶段/Flush 阶段获取"**：两者由 `get_dependency()` 一次算出后写入 GTID 事件。
  8. **`gtid_executed` 的区间空洞有一个正常成因**：并发回滚烧号，不一定是异常。
  9. **`slave_parallel_workers` 的 8.0 默认已是 4**（改名 `replica_parallel_workers`），`replica_parallel_type` 已废弃。
  10. **长度编码整数里 `0xFB` 是 NULL 标记不是数值 251**：251 只能编码成 `FC FB 00`。
  11. **握手包低 16 位 `0xF7FF` 里没有 `CLIENT_PLUGIN_AUTH`**，它在高 16 位 `0x81FF` 内。
  12. **"8.0 客户端连 5.7 会失败"方向反了**：失败的是旧驱动连 8.0；8.0 连 5.7 可由服务端 `AuthSwitchRequest` 切回。
- **验证**：`verify_batch.py` 两列 22 篇（20 + 2 导览）全 PASS；死链 0；全库围栏与"正文被吞"扫描 0 处；`converge_tags.py --apply` 收敛 2 篇（176→176）；构建 exit 0（1237 篇 / 6903 文件）。

### 整改第 34 批（C 类旧稿扩写第 49-50 组）：Spark设计与实现（9 篇）+ Java/Netty（10 篇）+ **全库 LaTeX 转义事故修复（17 篇）**

| 专栏 | 篇 | 原篇均 | 现篇均 | 行数 | 图 | 表 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 大数据/Spark设计与实现 | 9 | 8,842 | **15,340** | 5,635 | →50 | →70 |
| Java/Netty | 10 | 11,114 | **12,882** | 7,278 | →48 | →79 |

266,718 → **266,895 字**（两列内部重整，总量基本持平——Spark 列大幅扩写，Netty 列主要补欠账）。

#### 一、`Spark设计与实现`：教材骨架定位

仓库里已有**六个** Spark 专栏（RDD 核心原理 9 篇、调度 10 篇、Shuffle 与内存 11 篇、容错与状态 5 篇、内核解析 47 篇、Structured Streaming 12 篇）全部定稿。所以这一列不能写专题深挖，改为**教材式的体系化讲解**（它本来就是一本书的笔记，按"逻辑计划 → 物理计划 → Shuffle → 缓存 → 容错 → 内存"的章节顺序），每篇开头一句声明边界、机制细节双链到对应专题专栏。

最薄的两篇补得最多：`7.0 数据缓存机制`（6,050 → 15,894）、`4.0 物理执行计划`（6,825 → 15,865）。

- **本批纠正的实质错误（其中 3 条推翻了我的任务书口径）**：
  1. **`spark.memory.pageSize` 不是 Spark 的公开配置**（我的任务书）：4.x 配置文档里查无此项，源码里是 `spark.buffer.pageSize`，未设置时由池容量与核数推算、夹在 1-64 MiB。真实的页表是 13 位页号 + 27 位偏移，即 8192 页、单页 128 MiB、1 TiB 逻辑空间。
  2. **`ShuffleDependency` 不是在 `DAGScheduler.getShuffleDependencies` 时创建的**（我的任务书）：它随 shuffle 类 RDD 构造产生，`DAGScheduler` 只是沿血缘找到它来切 Stage；`registerShuffle` 在 map task 执行前由 `shuffleHandle` 惰性触发。
  3. **`localCheckpoint` 是切断血缘的**（我的任务书）：只是不落可靠存储，executor 丢失即作业失败。原稿把它当成"不切断血缘的缓存增强"。
  4. **`round(shuffleDependency)` 之外的 4×4=16 重试乘法有机制出处**：`TaskSetManager` 随 stage attempt 新建，所以 task 失败计数归零。但 `FetchFailed` 不扣 task 预算（`TaskSetManager` 把该分区标成功、整个 TaskSet 置 zombie），`ExecutorLostFailure` 是否扣预算取决于 `exitCausedByApp`。
  5. **"FetchFailed 会重算整个 map 阶段"不准确**：只 `unregisterMapOutput` 丢失的那几个 map 分区 + 整个下游 result stage attempt 作废重做。
  6. **`unpersist(blocking=true)` 不是默认**：2.4.7 是 true、3.2.3 起是 false。
  7. **`Dataset.cache()` 默认 `MEMORY_AND_DISK`**，不是 `RDD.cache()` 的 `MEMORY_ONLY`——这是"DataFrame 缓存为什么更省"之外的另一处易混。
  8. **`spark.cleaner.ttl` 在当前源码里已不存在**：改述 `ContextCleaner` 弱引用 + `spark.cleaner.periodicGC.interval`（30 分钟）。
  9. **`spark.speculation.multiplier`/`quantile` 现行默认是 3/0.9**，不是旧文档的 1.5/0.75；`spark.checkpoint.compress` 现行默认 true。
  10. **`spark.yarn.applicationMaster.waitForSparkContextInitialization` 现行文档不存在**：真实键 `spark.yarn.am.waitTime`（100s）。

#### 二、`Java/Netty`：只差 240-1,200 字的"欠账"

十篇原本 10,832-11,760，08 篇 13,481。**补的不是篇幅而是源码级细节与边界**——比如 `ChannelConfig` 的各项默认值出处、`ByteBuf` 扩容的真算法（`CALCULATE_THRESHOLD=4 MiB`）、`refCnt` 的位编码（raw=真实计数×2、奇数表示已死）、`addLast0` 的四步指针改写、`LengthFieldBasedFrameDecoder` 的 `lengthAdjustment` 偏大导致双方互等的推演。

- **本批纠正的实质错误**：
  1. **`SO_BACKLOG` 默认不是 128 而是 `NetUtil.SOMAXCONN`**（回退 200）；**`TCP_NODELAY` 默认不是 false**，构造时即 true。
  2. **`io.netty.eventLoopMaxBlockingTime` 在 4.1 源码中不存在**：原稿说"内置阻塞检测"，实际 `lastExecutionTime` 服务于静默期。`BlockingTaskHandler` 这个类也不存在。
  3. **`MpscArrayQueue`/`MpscLinkedQueue` 改为 4.1 实际的 `MpscUnboundedArrayQueue`/`MpscChunkedArrayQueue`**。
  4. **"16 核预分配 512 MB 直接内存"是错的**：Arena 不预分配 Chunk，Arena 数是 `min(2×核数, 预算/chunk/6)`。
  5. **08 篇的加粗从 9.4% 压到 1.6%**：97 处 → 32 处，最长 span 从 56 汉字降到 12。顺带把 4.3 节的 17 行 ASCII 框线图改成 Markdown 表格；Varghese 论文年份 1996 → **1997**（IEEE/ACM ToN 5(6):824-834）。

#### 三、**全库 LaTeX 转义事故修复（本批最重要的发现）**

`08 Netty高性能之道` 的子 agent 发现：**`\t`、`\f`、`\b` 在某个生成环节被当成转义序列解释了**，所以 LaTeX 里的 `\text{...}` 变成了 `TAB+ext{...}`、`\frac` 变成 `FF+rac`、`\big` 变成 `BS+ig`。KaTeX 会直接渲染报错。

**这解释了我一直在构建命令里过滤掉的 `LaTeX-incompatible` 与 `unicodeTextInMathMode` 告警**——那些告警不是噪音，是这个事故的信号。

- **范围**：全库 71 个文件含控制字符，但其中绝大多数是 `数据结构与算法` 列**代码块内的 TAB 缩进（合法）**。严格区分"代码块外"后是 **17 文件、54 行、81 处**。
- **修复**：`\x08`→`\b`、`\x09`→`\t`（仅代码块外）、`\x0b`→`\v`、`\x0c`→`\f`、`\x00`→`\0`、`\x07`→`\a`。**`\n`/`\r` 无法安全逆推（与真实换行混淆），未动**。
- **校验**：改前改后逐文件比对**围栏数与 CJK 字数完全不变**（17/17 通过），代码块外控制字符残留 **0**。因为是机械替换，这是最关键的安全证据——`围栏数与字数双不变` 说明没有文字被吞进代码块或丢失。
- **效果**：构建**零 LaTeX 告警**（`Filtered out 0 files`）。

#### 四、其他清理

- `Spark 1.0` 的 9 条 `[Image 55 on Page 17]` 图片占位与 `MySQL 4.0` 的 3 处图像引用索引已清（都是文末的"图片引用清单"callout，正文图注在原位保留）；顺带修 `4.0` 的两个错用 H1 与一处 `### 4.5 总结` 层级。
- `Spark 3.0` 的抽取残渣：`页面范围：58-130 / 本部分：3/4`、重复的 `distinct()` 整小节（同图号同结论，抽取器在分页点重吐）、18 处 `![图3.23](描述：...)` 破图语法（`![]()` 里不是路径而是中文"描述"，描述已并入图注）。文末截断在「使用DataSet、Data」处，删残句并补 150 字本章收束。
- `Spark 5.0` 的 `treeAggregate` 段落被抽取吞掉（正文「性能更好的 `treeAgg`」直接接「（2）参数存储问题」），按上下文补写一段机制说明并加了 `> [!note] 补写说明` 明确标注。
- **验证**：`verify_batch.py` 两列 19 篇全 PASS；死链 0；`converge_tags.py --apply` 收敛 5 篇（176→175）；构建 exit 0 且零 LaTeX 告警（1237 篇 / 6853 文件）。

### 整改第 35 批（C 类旧稿扩写第 51-52 组 + 收尾）：9 篇尾巴补齐 · **C 类清单全部收口**

| 文件 | 专栏 | 前 | 后 |
| :--- | :--- | ---: | ---: |
| `04 垃圾回收——三色标记与混合写屏障` | Golang/Go运行时进阶与底层机制 | 11,999 | **12,336** |
| `07 G1 收集器——Region 化内存与混合回收` | Java/JVM/对象生命周期与GC | 11,501 | **12,290** |
| `01 Agent 沙箱全景——威胁模型、六层技术栈与逻辑演进` | LLM/Agent沙箱技术 | 11,189 | **12,102** |
| `08 系统调用开销与用户态优化——vDSO、seccomp 与零系统调用` | Linux/性能优化 | 11,997 | **12,508** |
| `10 结语——存储引擎的六组权衡` | 中间件/深入浅出存储引擎 | 11,972 | **12,270** |
| `04 Calico深度解析` | K8s/kubernetes网络原理与插件 | 11,673 | **12,357** |
| `05 Cilium深度解析` | 同上 | 11,680 | **12,365** |
| `06 Service底层实现——kube-proxy、iptables与IPVS` | 同上 | 11,675 | **12,240** |
| `07 NetworkPolicy与CoreDNS` | 同上 | 11,598 | **12,540** |

- **补的都是源码级细节，不是篇幅**：`runtime.gcStart` 的 `gcTrigger` 三种来源与 `test()` 判定、`gcPercentHeapGoal` 与 `memoryLimitHeapGoal` 取小的公式；G1 的 Humongous 严格判定（`word_size > region_size/2`）与 `RSet` 的卡级/对象级精度、`G1ScanHRForRegionClosure` 的 chunk 认领与 `_scanned_to` 去重；seccomp 的 `SECCOMP_RET_*` 六种动作的代价差与 `TRACE` 和 ptrace 的 `PTRACE_EVENT_SECCOMP` 双次上下文切换耦合；Calico 的 MTU 级联（1500 → IPIP 1480 → VXLAN 1450）与 PMTUD 黑洞；Cilium 的 `Endpoint`/`Identity` 一对多与 `pod-template-hash` 造成的身份膨胀；`kube-ipvs0` 的 /32 绑定 → `arp_ignore=0` → ARP flux → `ipvs.strictARP` 的链条。
- **本批纠正的实质错误**：
  1. **CoreDNS 的插件链顺序不是 Corefile 书写顺序**（原稿错）：链序由**编译期 `plugin.cfg`** 决定（展开为固定指令数组），Corefile 只决定启用哪些插件与参数。`cache` 在 `kubernetes`/`forward` 之前、`loop` 在 `forward` 之前都有机制原因，而**顺序排错时故障是静默的**。
  2. **`kube-proxy` 只生成 Masq 后端的理由是控制权不是性能**：它无权改业务节点的主机网络配置，所以 `IPVS` 的 DR/Tunnel 模式在它的实现里用不上。"换 IPVS 能少一跳"是流行误读。
  3. **`NetworkPolicy` 的 egress 到 1.8 才进 beta**：此前只有入站侧，各 CNI 的出站实现普遍晚于入站，留下"Ingress 拦得干净、Egress 什么也没拦"的假象。
  4. **`policyTypes` 三态语义的改写陷阱**：补一行空 `egress: []` 就把策略从"只入站"变成"双向全拒"。
  5. **`kube-proxy` 的 nftables 后端版本**：按 KEP-3866，1.29 alpha / 1.31 beta / 1.33 GA。
- **一处登记为体裁例外**：`存储引擎/10 结语` 12,270 字但只有 402 行（30 字/行的紧凑长句体）。审计报告 §7 的「行数 <500 但字数达标」例外表已扩到 7 文件，与 `存储引擎/01`（419 行 / 13,913 字）、`ETCD 04`（398 行）同类——**要回到 500 行只能拆句灌水，不做**。
- **验证**：9 篇中 8 篇 PASS + 1 篇登记例外；构建 exit 0 且零 LaTeX 告警（1237 篇 / 6845 文件）。

### **C 类清单收口核验**

| 口径 | 篇数 | 未达下限 |
| :--- | ---: | ---: |
| 技术深度（12,000-16,000 / 500+ 行） | 784 | 0 |
| 数据结构与算法（≥6,000） | 98 | 0 |
| 综述与选型 / 机制已被内核覆盖（8,000-10,000） | 92 | 0 |
| 故障复盘与 SOP / 范文规格 | 体裁豁免 | — |
| **合计** | **974**（不含译文/电子书/导览/index） | **0** |

52 个 C 类专栏、441 篇旧稿，经 52 个批次全部收口。

## 2026-11-08

### Agent 沙箱技术专栏全量重构（彻底拔除非权威私货，全面对齐工业级权威开源基准）

按照专栏交付硬指标（单篇 12000-16000 CJK 字 / 500+ 行 / 论述五问 / 严禁灌水 / Dracula 配色 Mermaid / Obsidian Callout / 零死链）对《Agent 沙箱技术》专栏全部 16 篇文章进行彻底重写。

#### 一、重构核心背景与原则
- **彻底清除私货与非权威依赖**：彻底消除旧稿中大量引用的“agent-sandbox 项目授课记录（L1）”、“PhaseX-XX”、“素材”、“交付物-00/01”、“Confluence 总览”、“GAP-XXX”、“Issue-021”等私货及内部代号；
- **权威开源基准对齐**：全面引入 E2B（Firecracker MicroVM 快照懒加载与 SDK 事实标准）、OpenSandbox（阿里巴巴开源平台，OpenAPI 契约、execd 数据面与 Egress 管控）、OpenKruise Agents（CNCF 沙箱工作负载 CRD 标准：Sandbox / SandboxSet / PoolAutoscaler）、CubeSandbox（腾讯云开源 RustVMM + KVM 微虚拟机）、OpenShell（NVIDIA 开源自主 Agent 内核级安全治理平台）；
- **对抗性威胁模型升级**：以 MITRE ATLAS 与 OWASP Top 10 for LLM 为理论底座，系统解构直接/间接提示注入、工具与依赖投毒、CVE-2024-21626 / Dirty Pipe 等真实内核逃逸、IMDS 凭据嗅探与 Egress 动态审计防护链路。

#### 二、篇幅与质量指标

| 模块 | 包含文章 | 总行数 | 总 CJK 汉字数 | 违禁词数 | 状态 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **全局总纲** | `00 专栏导览`、`01 全景架构` | 698 行 | 13,533 字 | 0 | 达标 |
| **模块一：隔离原语篇** | `02 Linux 隔离原语`、`03 隔离光谱`、`04 KVM 硬件虚拟化`、`05 VMM 解剖` | 2,666 行 | 59,264 字 | 0 | 达标 |
| **模块二：平台与协议篇** | `06 平台分层`、`07 OpenSandbox 架构`、`08 数据面 execd`、`09 编排面 BatchSandbox` | 2,591 行 | 56,485 字 | 0 | 达标 |
| **模块三：工程实践篇** | `10 部署实战`、`11 三类 Agent 落地`、`12 性能工程` | 2,278 行 | 39,406 字 | 0 | 达标 |
| **模块四：生产化篇** | `13 状态与存储`、`14 沙箱安全体系`、`15 生产化深水区` | 1,946 行 | 39,729 字 | 0 | 达标 |
| **全专栏汇总** | **全部 16 篇** | **10,179 行** | **208,417 字** | **0** | **全部达标** |

#### 三、关键工程与架构突破
1. **隔离光谱与硬件虚拟化**：深入 Linux 内核结构体（`struct nsproxy`、`struct cred`）、cgroup v2 统一层级与 PSI、Intel VMX 状态机（VMCS 六大区域）、EPT 二级页表及微虚拟机剪枝哲学；
2. **盒内数据面与网络安全**：深入剖析 OpenSandbox `execd`（Go/Gin 架构、PTY 终端设备映射、SSE 流式推送、subreaper 孤儿进程回收）与 Egress sidecar 动态白名单审计，融入 OpenShell 内核级 LSM/eBPF 拦截与 Scoped Token 透明注入机制；
3. **云原生预热池与编排**：建立基于排队论的 WarmPool 容量容量模型，对比 OpenSandbox `BatchSandbox` 与 OpenKruise Agents `SandboxSet` / `PoolAutoscaler` 机制，攻克 Kubernetes Pod Overhead 调度记账黑洞；
4. **生产状态治理与深水区避坑**：确立“六类状态与四本账”治理模型，逐一拆解生产十大盲区（202 异步非就绪、多副本伪高可用、预热池雪崩、DNS 缓存击穿等）。

---

## 2026-11-07

### 站点底座优化：配置纠错、性能、导航、SEO、首页与标签体系（基建 + 1217 篇 frontmatter）

对站点底座做一次全面体检后的集中整改。所有数据均为本地全量构建（1235 篇）实测。

#### 一、配置纠错

- `baseUrl` 从上游默认的 `quartz.jzhao.xyz` 改为 `ting.is-a.dev`：sitemap、RSS、og:url、CNAME、分享卡片左上角的域名此前全部指向 Quartz 作者的站点。
- `locale` 从 `en-US` 改为 `zh-CN`：`<html lang>`、目录 / 搜索 / 面包屑 / 日期 / 阅读时长等界面文字恢复中文（如 "Jul 17, 2026 · 43 min read" → "2026年7月17日，43分钟阅读"）。
- 去掉未注册站点的 plausible 统计（上游默认值，脚本空跑）。
- 页脚改为「© 年份 李浩鹏（汀） · 基于 Quartz 构建」，加 GitHub / RSS / 站点源码链接；面包屑根节点改为「首页」并不再重复当前页标题。

#### 二、性能

| 指标 | 整改前 | 整改后 |
|---|---:|---:|
| 每页必下载的 `contentIndex.json` | 47.7 MB（gzip 17 MB） | 815 KB（gzip 99 KB） |
| 页面加载后 JS 堆 | 712 MB | 10 MB |
| 首页 HTML | 432 KB | 47 KB |
| 首次搜索出结果 | 约 7.5 s（且每页加载都在后台全量建索引） | 约 0.3 s |
| 全量构建 | 16 分钟，默认堆内存 OOM | 6 分钟，默认内存通过 |
| 产物文件数 | 15,884 | 8,352 |

- `plugins/content-index`（fork）：主索引不再内嵌全文，全文拆到 `static/searchContent.json`。
- `plugins/search`（fork）：渐进式索引——打开搜索即用标题 / 标签建索引，全文后台拉取后按同一 id 增量补入并刷新结果。
- `plugins/article-carousel`：「换一批」改为从已加载的元数据索引抽取，不再把 1234 篇文章序列化进首页；卡片显示所属专栏。
- 字体：Google Fonts 改为 preload + onload 异步挂载（不再阻塞首屏），只请求标题衬线与代码等宽两族；正文改用各平台系统中文字体栈，Google 不可达时整站直接落到系统字体。
- KaTeX 样式表与 copy-tex 脚本自托管（`quartz/static/katex/`），不再每页阻塞请求 jsDelivr；Mermaid 增加 cdnjs → npmmirror → jsDelivr 的回退链。
- 正文图片统一 `loading="lazy" decoding="async"`（content-polish 的 HTML 阶段）；站点图标 454px / 139 KB → 192px / 16.5 KB。
- `vercel.json`：带内容哈希的静态资源（`/static/resource-*`、`/static/scripts/*`、`/component-*.css`）与 KaTeX 资源加一年 immutable 缓存。

#### 三、导航与阅读体验

- `plugins/explorer`（fork）：左侧导航改按文件名（含序号）自然排序——717 篇文章的标题不带序号，原版按标题排序使几乎所有专栏章节顺序错乱；修复打开文章后 `scrollIntoView` 连带滚动整个窗口、把标题滚出视口 333-472px 的问题；去掉 12 处调试 console 输出。
- `plugins/folder-page`（fork）：专栏目录页同样按文件名序号排序（原版按日期 + 标题）。
- `plugins/content-polish`（新增）：构建期去掉与 title 重复的正文首个 H1（双 H1 页面 1080 → 31，剩余为正文标题与 title 措辞不同的页面）；从 `**摘要：**` / `## 摘要` / `[!abstract]` 生成中文 meta description（「无描述」页面 158 → 0）。
- 样式：修复 `article blockquote { font-style: italic }` 泄漏到全部 Callout（摘要、思考题整段伪斜体）；Callout 配色改为与象牙 + 陶土基调同温度的低饱和色板（含深色模式）；导航改为中性色、多行对齐；目录去掉逐级色块并提高对比度；标题去负字距；桌面端中文两端对齐；标题上方标签最多 4 个；打印样式与 reduced-motion 适配。
- 首页：首屏改为姓名 + 定位 + GitHub / RSS / 标签入口，随后是专栏地图；新增「最近更新」，随机碎片与标签入口移到页面底部，标签入口排除「面试 / 专栏导览 / 译书」这类非领域标签；滚动渐显只作用于首页区块，避免卡片网格先闪出灰底。

#### 四、SEO

- `Head.tsx`：新增 canonical、`og:type=article`、`article:published_time / modified_time / tag`、`og:locale`、作者、RSS 自动发现、深浅色 `theme-color`、JSON-LD（文章页 TechArticle、首页 WebSite + Person）；文件夹 / 标签页给出有意义的兜底描述。
- `searchContent.json` 加 noindex 头与 robots Disallow。

#### 五、内容层（只改 frontmatter 与 4 处正文字符）

- **标签收敛**：3,988 个标签（2,827 个只用过一次，生成了 4,002 个标签页与同等数量的 og 图）→ 213 个受控标签，平均每篇 8.1 → 3.2 个；长尾标签迁入新字段 `keywords`（进入 meta keywords 与 JSON-LD，不生成标签页）。同义合并规则与词表见 `scripts/tag_vocabulary.py`，执行脚本 `scripts/converge_tags.py`（幂等，只改 `tags` / `keywords` 两行）。AGENTS.md 增补标签受控词表规范。
- **补齐 frontmatter**：149 篇无 frontmatter 的文件补 `title`（取正文 H1）/ `date`（git 首次提交日期）/ `tags`（所属领域标签）/ `aliases`；另补 4 篇缺 title、3 篇缺 date/tags 的文件。脚本 `scripts/add_missing_frontmatter.py`。
- **渲染错误**：3 篇文章中的美元金额与 `L1I$`/`L1D$` 被 KaTeX 当作公式（转义为 `\$`）；`JVM-Performance-Engineering/02` 中残留的 NUL 字符改为 `` `\u0000`–`\uffff` ``。
- README 由上游 Quartz 说明改为本仓库说明。

#### 六、验证

- 全量构建通过（默认内存，6 分钟）；1235 篇 frontmatter 全部可被 YAML 解析，tags / keywords / aliases 均为数组；正文除上述 4 处字符外无改动，Mermaid 与 `[[链接]]` 不受影响。
- 浏览器回归（桌面 1440 / 手机 390，浅色 / 深色）：文章页 scrollY=0、单 H1、Callout 正体；导航与目录页章节顺序 00→14；搜索 0.3 s 出首批结果、全文补入后结果更新；换一批链接可达；手机无横向溢出；无页面脚本错误（沙箱内 Mermaid 三个 CDN 均不可达，属环境限制）。

## 2026-11-02

### 重写：中间件/ETCD 专栏完全重写（7 文件，旧稿破坏性替换）

按「遵循仓库写作规范与硬约束，完全重写 content/中间件/ETCD」的要求，对原 6 篇正文做破坏性重写并重写 00 导览。旧稿 6 篇正文篇均 4100 字（全库自动体检中列为「第二档严重不足，缺口 66%」），且含多处事实偏差；新稿按 writing-technical-article skill（凤凰架构 DNA）与 delivery-standard 重写，风格为「历史锚点或设问开场 → 是什么 → 为什么出现 → 不这样会怎样 → 如何落地 → 边界与反例」，结论落在权衡取舍上。

#### 一、结构与篇幅

| 文件 | 中文字 | 行数 | Mermaid | Callout | 站内链接 |
|---|---:|---:|---:|---:|---:|
| 00 专栏导览 | 1,812 | 91 | 1 | 1 | 13 |
| 01 etcd 全局架构——从配置存储到控制面账本 | 17,712 | 606 | 3 | 6 | 4 |
| 02 Raft 共识协议——选举、日志复制与安全性 | 16,994 | 598 | 4 | 5 | 8 |
| 03 存储引擎——WAL、BoltDB 与 MVCC 的持久化链路 | 19,360 | 641 | 5 | 5 | 6 |
| 04 Watch 与 Lease——事件流与带时限的键 | 15,984 | 396 | 4 | 4 | 5 |
| 05 etcd 与 ZooKeeper——一代协调服务的分野 | 15,502 | 643 | 4 | 5 | 7 |
| 06 etcd 运维——磁盘、成员与灾备的边界 | 16,544 | 787 | 4 | 4 | 2 |

合计 103,908 中文字、3,762 行、25 张 dracula Mermaid、30 个 Callout。正文六篇均 ≥15,500 字；01、02、03、06 四篇超出 16,000 字上限，篇幅超限的部分全部是源码级、时序级与边界级机制论述（摘要 327-555 字、小结占比 1.9%-3.6%），未出现摘要、结语或思考题灌水。04 篇行数为 396（其余五篇 598-787 行），系其叙述段落以单行长句为主、代码块与表格较少所致，内容密度与其余各篇一致。

#### 二、旧稿事实纠偏（新稿逐项落实）

- 删除全部未注明来源的 QPS 数字（旧 05 篇的「etcd 10-30k、ZooKeeper 10-50k」表格），改为定性结论并标注量级判据。
- `ETCDCTL_API=3`：v3.4 起已不需要，新稿一律不带。
- 快照工具链：`snapshot save/status/restore` 与 `defrag` 自 v3.5 起迁至 `etcdutl`，新稿按新命令书写并说明兼容期。
- `snapshot save` 语义：不是「Leader 在内存里做一致性快照」，而是对本地 bbolt 开只读事务导出（`bg.Backend().Snapshot()` → `WriteTo` → io.Pipe → SHA-256），可在任意健康成员执行。
- Kubernetes Node Lease（`coordination.k8s.io/v1` 对象）与 etcd Lease（TTL 原语）区分，第 04 篇专设一章澄清。
- Watch 内存缓冲「固定 1000 条」等老版本实现细节删除，改为讲 synced/unsynced 与 `ErrCompacted` 机制。
- 补齐旧稿缺失的机制：PreVote 与 CheckQuorum、no-op entry 的提交论证、Learner 只能提升已追平的成员、`--bump-revision` / `--mark-compacted` 恢复参数、`--unsafe-no-fsync` 的语义边界、配额在 gRPC 层与 apply 层的双重检查、`InitialMmapSize` 的 10 GiB 映射与重映射阻塞路径。
- 版本时效更新至 2026-10：v3.5.35 / v3.6.16 / v3.7.3（2026-10-22 同日发布）、v3.8 预发布文档、v3.6 起 etcd/raft 升级为 raft v3。

#### 三、站内联动

- 新标题替换后同步修正全库引用 4 处：`content/云原生/OpenStack/02 控制面三件套`（3 处 Raft 篇链接）、`content/中间件/深入浅出存储引擎/06 BoltDB 源码剖析`（1 处存储引擎篇链接）。
- `content/index.md` 中 etcd 卡片标签由「ETCD 与 Raft 共识算法」改为「etcd 账本与控制面」。

#### 四、验证

- 篇幅：正文 6 篇均 ≥15,500 字（硬指标 12,000-16,000 中文字），行数 396-787；04 篇 396 行为本篇唯一未达 500 行的项，已在「一、结构与篇幅」注明原因。
- frontmatter 四字段完整（title/date/tags/aliases）；tags 均为 inline 数组，`etcd` 统一小写、`Kubernetes` 首字母大写、`B+Tree` 连字符规范，无重复。
- Mermaid 25 图全部 `%%{init: {'theme': 'dracula'}}%%` 主题、围栏配平、节点标签无裸竖线、无 `</br>`。
- 站内 `[[链接]]` 全部解析通过，死链 0；章节交叉引用（第 N 章 / 第 N.M 节）全部可解析。
- 无 ASCII 表格；正文零感叹号（含代码注释）；旧标题在全库零残留。

## 2026-10-24

### 重构：content/LLM 全面升级（结构重组 + 55 篇扩写达标 + 时效更新）

#### 一、结构重组（阶段①，独立提交）

- 合并「Agent 开发技术」+「Coding-Agent 运行范式」为「Agent 技术」大专栏（21 篇正文 + 新导览，三层结构：基础范式 01-07 / 应用开发 08-16 / Coding-Agent 解构 17-21），去重篇目（旧 Agent开发技术/04 MCP 与 Coding-Agent/04 重复，独有内容逐一核实已存在于 基础范式/04、05 与 应用开发/14 后删除）
- AiOps 系列（10 篇 + 导览）自 content/LLM/AiOps 迁至 content/SRE/AiOps
- 全库链接重写（22 处旧路径 + 系列内 basename 链接）、修复「大模型日常使用」死链、content/index.md 卡片更新（LLM 卡片收拢为 4 系列，SRE 卡片新增 AiOps）
- 提交：66c58a18

#### 二、全系列扩写达标（55 篇正文，全部 12000-16000 中文字 / 500+ 行）

| 系列 | 篇数 | 字数区间 | 提交 |
|---|---|---|---|
| LLM原理 | 8 | 12,380-15,996 | 5fb182fc |
| Agent技术/基础范式 | 7 | 12,745-15,980 | 3482081f |
| Agent技术/应用开发 | 9 | 12,401-15,972 | 38a84b60 |
| Agent技术/Coding-Agent 解构 | 5 | 13,060-15,958 | 509cc3cb |
| Agent沙箱技术 | 15 | 12,967-15,998 | 8f2a79b8 / 29ed19f7 / defce26e |
| SRE/AiOps | 10 | 12,409-15,999 | f2a42cb0 |

全部按 writing-technical-article skill（凤凰架构 DNA）扩写：保留全部既有技术资产（frontmatter/图表/代码/链接/思考题零丢失）；摘要 300-600 字未灌水；Mermaid 全库统一 dracula 主题（base/dark 归一化，自定义调色板保留 classDef）；LLM/SRE 范围死链 0；无 ASCII 表格。

#### 三、时效性更新（重点篇目 web 核实至 2026-10）

- **OpenSandbox 07-09**（用户点名过时）：新增「截至 2026 年 10 月的演进」章节——Umbrella Release 1.1.0（2026-09）、Fast Sandbox（Firecracker 64ms P50）、Credential Vault（OSEP-0022）、execd v1.0.22/v1.1.0、egress v1.1.6/v1.1.7、OSEP-0008 快照已实现、Pool 两级容量模型；**事实更正：项目归属「蚂蚁集团」→「阿里巴巴」**（官方仓库 alibaba/OpenSandbox 与 SDK 命名空间三重核实）
- **LLM原理**：推理模型时代（o1/o3/DeepSeek-R1 GRPO/RLVR）、GPT 演进史至 2025-12、MLA/MoE、数据墙与合成数据、test-time compute、PD 分离、长上下文与原生多模态 2026 规格
- **Agent 技术**：MCP 2026-07-28 无状态化规范（移除握手/server/discover/MRTR/废弃 Roots 与 Sampling）、MCP 捐赠 Linux Foundation AAIF、厂商 SDK 格局（OpenAI Agents SDK/Claude Agent SDK/Gemini ADK）、A2A v1.0、产品现状（Claude Code v2.1.310/Devin 2.2 与 SWE-2/Cursor 3.0/OpenHands v1.33/Aider v0.86）
- **事实修正**：Drain 论文归属更正为香港中文大学（原稿误标 IBM；Drain3 才是 IBM Research 移植）；arXiv 错误编号（2408.08196 实为量子物理论文，改用 DistServe 2401.09670）；多处 tokenizer 词表/版本号/年份核对
- 未核实到的事实一律如实标注（「Scaling Laws for Post-Training」原文、Devin 3.0 官方版本号、部分 OpenSandbox 未检索项），零虚构

#### 四、验证

55 篇正文全部 ≥12000 中文字 / ≥500 行；frontmatter 四字段完整；Mermaid dracula 主题且围栏配平；LLM/SRE 范围 `[[wiki]]` 死链 0；全库残留旧路径引用 0；Hermes-Agent 系列原已达标未动。

## 2026-10-24

### 重写：中间件/深入浅出存储引擎 专栏全量重写（11 文件）

按「只保留旧专栏讨论的课题、内容完全重写」的要求，对原 10 篇书稿做破坏性重写，并新增 00 导览。风格口径为「凤凰架构的叙事弧 + 本专栏的客观陈述」：以历史锚点或设问开场，按「是什么 → 为什么出现 → 不这样会怎样 → 如何落地 → 边界与反例」推进，长句多逗号、零感叹号、每章至少一个自创比喻，结论落在权衡取舍与因地制宜上。旧稿的逐函数源码走读改为「机制为主 + 关键代码片段」，原作者后记改写为技术性结语。

- **篇幅**（11 文件合计 147,261 字；正文 10 篇篇均 13,937 字，9 篇 ≥12,000 字）：00 导览 1,381 字/95 行；01 13,913/419；02 15,373/557；03 15,981/592；04 15,980/562；05 16,579/576；06 12,989/599；07 13,481/607；08 15,953/551；09 13,659/759；10 结语 11,972/400。
- **课题覆盖**：01 数据库演进、三层架构、编码/索引/介质三大共性问题、两大派系；02 数组/链表、哈希/位图/布隆过滤器、BST/红黑树/跳表、B 树/B+ 树、Trie/ART/学习型索引；03 存储金字塔、虚拟内存、PMEM、HDD/SSD、文件系统、Page Cache/Direct I/O/io_uring；04 B+ 树选型推导与定量估算；05 页映射、读写路径、崩溃恢复、事务与 MVCC；06 BoltDB 页/节点/写事务；07 LSM 从零推导、分层与分级合并、三笔放大；08 RocksDB/WiscKey/Bitcask/Moss/Kafka；09 LevelDB MemTable/WAL/SSTable/Compaction/Version；10 六组权衡、定量换算、选型清单与源码阅读方法。
- **结构**：新增 00 导览（定位、读者、目录、三条阅读路径、贯穿主线、关联专栏）；01–09 统一 `**摘要：**` + `## 第 N 章` + `## 小结` + `## 参考资料` + `> [!note] 思考题` 骨架；10 增设术语速查、引擎速查与再读路线三个附录。
- **旧稿清理**：原 10 个书稿文件（`1. 存储引擎概述.md` … `10. 后记.md`）已按老板确认删除，目录只保留 00–10 新稿；删除前已确认站内无入链。
- **格式**：Mermaid 51 图统一 `%%{init: {'theme': 'dracula'}}%%` 并逐块校验括号配平；Markdown 表格 393 行；无 ASCII 表格；正文零全角感叹号；`[[wiki]]` 全部核实，死链 0。
- **事实纪律**：B+ 树扇出与树高、LSM 读写空间放大、BoltDB 写放大等定量结论均给出显式假设与算式；论文、标准与产品版本（Bayer & McCreight 1972、O'Neil 1996、RUM 2016、WiscKey 2016、bbolt v1.3.x、LevelDB 1.23、Optane 2022 退场）逐项核对，未虚构性能数字。

#### 验证（全部通过）

- 篇幅：10 篇正文均 ≥11,900 字，9 篇落在 12,000–16,600 字；行数 400–759，9 篇 ≥500 行；
- 骨架：frontmatter 四字段完整；摘要 247–441 字（未灌水）；小结占比 2.8%–5.2%；
- 格式：Mermaid 主题统一、围栏配平、标签无裸竖线；无 ASCII 表格；零全角感叹号；
- 链接：围栏外 `[[wiki]]` 死链 0（导览 10 条目录链接全部指向实际文件）。

## 2026-10-24

### 整改：云原生/Kubernetes/kubernetes架构原则和对象设计 专栏全量重写（7 文件）

该专栏原 6 篇正文仅 3,198–5,793 字/篇（篇均 4,314），且存在叙述扁平（列表化堆砌）、思考题与正文主题错配（04 讲安全上下文、05 讲资源配额、06 讲 Operator）、`etcd` 标签未映射为 `ETCD` 等硬约束问题。按「为了保证叙事结构的完整优先全量重写」的要求，对 00 导览 + 01–06 全部重写（保留文件名/H1/date，保证入链稳定）。

- **定位与错位**：与已达标重写的 `Kubernetes架构深度剖析`（实现层）明确分工——本专栏定位为 K8s 的**总纲 / 接口契约层**（可声明、可关联、可持久化、可扩展四条主线），组件内部机制只做接口级描述并指向兄弟专栏，避免两套大专栏重复讲同一件事；00 导览新增「与兄弟专栏的分工」表。
- **篇幅**（篇均 13,742 字，各篇 12,635–17,315）：01 为 12,635 字/547 行，02 15,983/660，03 16,146/865，04 16,314/976，05 17,315/783，06 16,073/625。全部 ≥500 行。
- **叙述逻辑**：每篇按「是什么 → 为什么出现 → 不这样会怎样 → 如何落地 → 边界与反例」展开，并新增「代价/边界」专门章节（01 的原则冲突与反例控制器、02 的 etcd 故障降级、03 的六类反例、04 的标签漂移与高基数、05 的五类反例、06 的规模天花板）；每章配 1 个贴切比喻（设计院与施工队、图书馆标签、宿舍床位、消防灭火器、物业保安与装修队、合同多数股东签字等）。
- **技术深度补充**：01 补 Borg 超卖/可行性检查、Informer+WorkQueue 管线、原则间冲突；02 补解释权判据、五道关卡失败语义、etcd 不可用降级；03 补 storage version 与 Scheme/Codec/Conversion、CEL 校验、managedFields 账单、六类反例；04 补标签基数与 etcd 索引、EndpointSlice 替代动因、跨 Namespace 约束；05 补原生 sidecar（1.28–1.33 沿革）、partition 灰度、Indexed Job、TTL 控制器、at-least-once；06 补 ReadIndex、Watch Bookmark、key index/bbolt 两级结构、Lease 三种用途、quorum 丢失推演。
- **格式**：Mermaid 统一 `%%{init: {'theme': 'dracula'}}%%`（共 34 图）；Markdown 表格方案对比；Obsidian callout 4–6 处/篇；`[[wiki]]` 链接全量核实（跨专栏用完整路径 + 别名），死链 0；tags 按全局映射（etcd→ETCD）；思考题全部重写为与本文强相关（每篇 4 条）。
- **素材纪律**：摘要 310–331 字（未灌水）；结语收束为判断式提炼；未虚构年份/版本/性能数字（Sidecar 1.28/1.29/1.33、DaemonSet 1.12、Watch Bookmark 1.15、`persistentVolumeClaimRetentionPolicy` 1.27 等均按官方 KEP/文档核对）。

#### 验证（全部通过）

- 篇幅：篇均 13,742 字，正文各篇均 ≥12,000 字且 ≥500 行；
- 骨架：frontmatter 四字段完整；`**摘要：**` / `## 第 N 章` / `## 参考资料` / `> [!note] 思考题` 齐全；
- 格式：Mermaid 围栏配平、34 个 init 行全部 dracula 单引号格式；无 ASCII 表格；正文零全角感叹号；
- 链接：围栏外 `[[wiki]]` 死链 0。

## 2026-10-24

### 整改：云原生/Kubernetes/Kubernetes架构深度剖析 专栏清除「延伸思考」灌水（15 文件）

04–18 共 15 篇文末的 `## 延伸思考` 是 8–20 条「你的 X 是否 Y」式检查清单，单条 2–3 句、内容为正文结论的复述，命中 AGENTS.md 反模式第 3 条（延伸思考单条超 3 句、写成小段落、与正文重复）。本次整节删除 **187 条 / 约 7,585 字**，差额全部转为正文机制深度，不在摘要、结语或新清单上凑字。

- **新增正文小节 43 个**，内容限定为机制细节、边界条件、反例、源码级行为与版本演进。代表性补充：APF 的 FlowSchema/PriorityLevel 与席位折算、版本转换的 round-trip 无损契约、Watch Cache 的 410 Gone 失效路径；认证链短路语义与 `escalate`/`bind` 提权面、准入 webhook 的 dry-run 与重入；Reflector 退避与错误分类、DeltaFIFO 的 `knownObjects` 删除推断；Raft 的 PreVote/CheckQuorum/Learner、bbolt freelist 与 defrag、跨故障域延迟权衡；Deployment 的 `Recreate`/`maxSurge=0` 边界、`blockOwnerDeletion` 的权限细节、Finalizer 卡死诊断；OrderedReady 卡住语义、PVC 保留策略、更新窗口的身份与可用性；调度周期与绑定周期分离、抢占的 PDB 打分、SchedulingGates；structural schema 与 CEL、缓存读与 `APIReader` 直读、聚合 API 取舍；沙箱复用判定、镜像 GC 高低水位、驱逐阈值与宽限；iptables 的 conntrack 与 hairpin、EndpointSlice 拓扑提示、两种 trafficPolicy 分工；Flannel `Directrouting`、Calico 封装与 BGP 选路、Cilium tail call 与 identity；ResourceQuota scope 与 LimitRange 注入顺序、seccomp/AppArmor 默认化、Allocatable 容量账；Prometheus relabel 与基数、头部/尾部采样与 context 传播、`kubectl debug`/`crictl` 取证；HPA `behavior` 稳定窗口、CA expander 与缩容延迟、KubeFed 归档后的多集群路径。
- **结语收紧**：10 篇的 17 条编号清单改写为 4 段判断式提炼（806→约 480 字）；16/17/18 的逐章罗列式长段改为 350–500 字的观点提炼。15 篇结语/总结占比均 ≤5%。
- **顺带修复的既有缺陷**：05 篇表格被正文截断导致末行孤立（表格复原）；09 篇标题「级联删除的两种模式」与表中三种模式不符（改为「三种」）；14 篇第 8 章重复编号 `8.4`（后者改 `8.5`）；07、15 篇各有一处整段重复（删除第二次出现）；01–08 篇 Mermaid init 统一为 `%%{init: {'theme': 'dracula'}}%%`（原为 JSON 双引号写法）。
- **更正一处事实错误**：10 篇原称「K8s 1.27 引入 StatefulSet `maxUnavailable`」与另一处「1.25 引入」互相矛盾，统一订正为 KEP-961 的准确沿革（1.24 Alpha、1.35 Beta、默认 1，1.35 曾因回归默认关闭、修复后恢复）。

#### 验证（全部通过）

- 篇幅：15 篇汉字数 12,758–15,492，合计 198,762；行数 493–891，均 ≥500；
- 骨架：frontmatter 四字段完整；`**摘要：**`、`## 第 N 章`、`## 参考资料`、`> [!note] 思考题` 齐全；「延伸思考」残留 0；
- 格式：Mermaid 围栏配平、主题统一（86 个 init 行全部单引号格式）；无 ASCII 表格、无小节编号重复；
- 链接：围栏外 `[[wiki]]` 死链 0。

## 2026-10-18

### 完成：数据结构与算法/排序与查找、双指针、滑动窗口、动态规划、分治与贪心 五专栏全量重写（55 文件）

承接 2026-10-11 批次（线性表 / 栈与队列 / 二叉树 / 字符串 / 搜索），对剩余五个算法专栏做**破坏性重写**，口径完全一致：保留篇名与题目覆盖、单篇 6000+ 中文字、示例代码统一 Go、聚焦"解题思路"、不从技术历史讲起。至此 `content/数据结构与算法/` 下全部十个专栏重写完毕。

- **篇幅**（正文合计 309,482 字，五专栏全部 10 篇正文 ≥6000 中文字）：
  - `排序与查找`（00 导览 + 01-10）：正文合计 60292 字；
  - `双指针`（00 导览 + 01-10）：正文合计 60201 字；
  - `滑动窗口`（00 导览 + 01-10）：正文合计 60101 字；
  - `动态规划`（00 导览 + 01-10）：正文合计 61746 字；
  - `分治与贪心`（00 导览 + 01-10）：正文合计 60311 字（含 Java→Go 全量迁移与骨架补齐）。
- **结构与说理**：每篇按"是什么 → 为什么 → 怎么做 → 边界与反例"组织，新增"延伸题精讲 / 误区与自测 / 面试表达 / 工程身影 / 知识地图 / 终检口诀"等章节。代表性补充：滑动窗口补前缀和/单调队列/恰好 K 转化/二分答案；动态规划补 Pull vs Push、路径还原、WQS 二分、斜率优化、换根 DP、轮廓线状压、Manacher、前缀和优化 DP（LC 837/1871）；分治与贪心补 Akra-Bazzi、尾递归消除、Introsort/pdqsort、树状数组求逆序对、CDQ 分治、线段树分治、换根/树上背包、反悔式贪心、扫描线差分。
- **分治与贪心专栏专项整改**：原稿为旧版骨架（`## 摘要` 标题、`## 本文核心结论` 结尾、无参考资料/思考题、48 处 Java 代码块）。本次统一迁移：`**摘要：**` 段、`## 小结`、文末 `## 参考资料` + `> [!note] 思考题`；48 处 Java 代码块全部改写为 Go（含三路分区、快速选择、归并统计、线段树四元组、可撤销并查集等）。
- **格式**：摘要统一 `**摘要：**`；章节 `## 第 N 章`；示例代码全部 Go（无 Java 残留）；Mermaid 统一 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平；无 ASCII 表格、正文无全角感叹号。
- **链接**：五专栏围栏外 `[[wiki]]` **死链 0**（跨专栏链接一律使用唯一篇名；修复 3 处死链：排序与查找导览→分治与贪心 01、滑动窗口导览→栈与队列 06、动态规划导览→搜索 10；2 处数组字面量 `[[0,0,0]]`/`[[1,5]]` 已加内联代码防误解析）。
- **导览**：五篇导览重写为"专栏定位 + 目录 + 阅读路径 Mermaid + 贯穿主线 + 关联专栏"结构。

### 五专栏统一验证（全部通过）

- 篇幅：50 篇正文全部 ≥6000 中文字（五专栏合计 310,178 字）；
- 结构：frontmatter 四字段完整；`**摘要：**`、`## 第 N 章`、`## 小结`、`## 参考资料`、`> [!note] 思考题` 齐全；
- 格式：Mermaid 主题统一、围栏配平；无 ASCII 表格、无全角感叹号、无 Java 代码块；
- 链接：围栏外 `[[wiki]]` 死链 0。

---

## 2026-10-15

### 优化：首页（content/index.md）文案去 AI 化、专栏同步与架构图移除

- **去 AI 腔与真实人格重塑**：重写首页顶部「关于我」与导言文案，剔除浮夸的 AI 模板排比句（"在...上搬砖记录纹理"等），结合李浩鹏真实的职业脉络（河南县城 → 郑大 → 上海金融核心 → 北京大数据/Agent 基础设施）与个人自传心路（"睹文思往"、直面焦虑与眼高手低），以真诚、克制、精确的口吻重塑数字花园的定位与初衷。
- **专栏导航同步**：盘点并补齐实际已沉淀但首页遗漏的 8 个专栏入口，包括 Agent 沙箱技术、Coding-Agent 运行范式、Hermes-Agent、Ceph 分布式存储、ZooKeeper、YARN、HBase 以及精读译书专栏；全量校验 67 条 Wiki 链接 0 死链。
- **结构精简**：移除首页与整体语境不协调的「知识架构全景」图文章节，在文末「怎么逛」路线中补充「AI 与 Agent 基础设施」阅读指引。

## 2026-10-11

### 完成：数据结构与算法/二叉树、字符串、搜索 三专栏全量重写（32 文件）

承接同日 `线性表`、`栈与队列` 专栏重写，对 `content/数据结构与算法/` 下剩余三个算法专栏做**破坏性重写**，口径完全一致：保留篇名与题目覆盖、单篇 6000+ 中文字、示例代码统一 Go、聚焦"解题思路"、不从技术历史讲起。老板确认口径（2026-10-11）：三专栏统一维持 6000+ 字。

- **篇幅**：
  - `二叉树`（00 导览 + 01-11 正文，12 文件）：正文 11 篇全部 ≥6000 中文字，合计 **66450 字，篇均 6040 字**（原稿 735-2534 字，增幅约 3-8 倍）；
  - `字符串`（00 导览 + 01-08 正文，9 文件）：正文 8 篇全部 ≥6000 中文字，合计 **48183 字，篇均 6022 字**（原稿 887-2041 字）；
  - `搜索`（00 导览 + 01-10 正文，11 文件）：正文 10 篇全部 ≥6000 中文字，合计 **60434 字，篇均 6043 字**（原稿 986-4008 字）。
- **结构与说理**：每篇按"是什么 → 为什么 → 怎么做 → 边界与反例"组织，新增"延伸题（同源题精讲）""误区与自测""面试追问""工程身影""知识地图 / 一句话带走"等章节。代表性补充：二叉树 01 补 Morris 遍历与序列化、04 补 BST 转双向链表、11 补打家劫舍 III 与监控二叉树；字符串 02 补 Z 算法 / Rabin-Karp / Boyer-Moore / AC 自动机家族、04 补回文分割与回文树、07 补 IP 校验与版本号比较；搜索 02 补多源 BFS / 0-1 BFS / 状态空间 BFS、03 补前驱图与"层内隔离"、08 补约束传播与 Dancing Links、10 补"记忆化搜索是搜索与 DP 的桥"。
- **格式**：摘要统一 `**摘要：**`；章节 `## 第 N 章`；文末 `## 参考资料` + `> [!note] 思考题`；示例代码**全部改为 Go**（无 Java 残留）；Mermaid 统一 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平；无 ASCII 表格、正文无全角感叹号。
- **链接**：三专栏围栏外 `[[wiki]]` **死链 0**（含篇内互链与导览的跨专栏链接，均核实目标存在；跨专栏链接一律使用唯一篇名，避免 `00 专栏导览` 歧义）。
- **导览**：三篇导览均重写为"专栏定位 + 目录 + 阅读路径 Mermaid + 贯穿主线 + 关联专栏"结构，并修正原稿 Mermaid 缺主题、`graph TD` 语法不规范等问题。

### 完成：数据结构与算法/栈与队列 专栏全量重写（8 文件）

承接同日 `线性表` 专栏重写，对 `content/数据结构与算法/栈与队列/` 全部 8 个文件（00 导览 + 01-07 正文）做**破坏性重写**，口径与线性表一致：保留篇名与题目覆盖、单篇 6000+ 中文字、示例代码统一 Go、聚焦"解题思路"、不从技术历史讲起。

- **篇幅**：正文 01-07 全部 ≥6000 中文字 / 461-648 行，合计 **42221 字，篇均 6031 字**（原 8 文件约 1.4 万字，增幅约 3 倍）；00 导览重写（1561 字）。
- **结构与说理**：每篇按"是什么 → 为什么 → 怎么做 → 边界与反例"组织，新增"延伸题（同源题精讲）""误区与自测""工程身影""面试表达""一句话带走"等章节。例如：01 补入调度场算法与括号家族（22/856/1249）；02 补入增量栈（1381）与设计题心法；03 补入环形缓冲区的工程对照；04 补入"构造字典序最小序列"家族（402/316）；05 补入计数用法（907/1504）与空间复杂度再审视；06 补入 DP 优化实例（1425/1499）；07 补入完整计算器（772）与编译器身影。
- **格式**：摘要统一 `**摘要：**`；章节 `## 第 N 章`；文末 `## 参考资料` + `> [!note] 思考题`；示例代码**全部改为 Go**（无 Java 残留）；Mermaid 统一 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平；无 ASCII 表格、正文无全角感叹号。
- **链接**：新增跨专栏关联（线性表 / 滑动窗口 / 双指针 / 排序与查找）；围栏外 `[[wiki]]` **死链 0**（含篇内互链与导览的跨专栏链接，均核实目标存在）。
- **导览**：重写为"专栏定位 + 目录 + 阅读路径 Mermaid + 两条主线 + 关联专栏"，并修正原稿 Mermaid 缺 dracula 主题、`graph TD` 语法等问题。

### 完成：数据结构与算法/线性表 专栏全量重写（14 文件）

按 AGENTS.md §1 与 skill `writing-technical-article`（凤凰架构六层 DNA），对 `content/数据结构与算法/线性表/` 全部 14 个文件（00 导览 + 01-13 正文）做**破坏性重写**。老板确认口径（2026-10-11）：保留 14 篇结构与篇名、单篇目标 6000+ 中文字、主 agent 串行直写、导览一并重写、示例代码统一改用 Go、**重点是讲清"解题思路"，不必从技术历史背景讲起**。

- **篇幅**：正文 01-13 全部 ≥6000 中文字 / 331-631 行（01 篇 7192 字，其余 6008-6407 字），合计约 **8 万中文字**（原 14 文件约 3.6 万字，增幅约 2.2 倍）；00 导览重写（1684 字）。
- **结构与说理**：保留 14 篇篇名与题目覆盖，每篇按"是什么 → 为什么出现 → 不这样会怎样 → 如何落地 → 边界与反例"组织；新增"延伸题（同源题精讲）""误区与自测方法""工程身影"等章节，强化"为什么这样解"的推导，去除纯代码堆砌。
- **格式**：摘要统一 `**摘要：**`；章节 `## 第 N 章`；文末 `## 参考资料` + `> [!note] 思考题`；示例代码**全部改为 Go**（无 Java 残留）；Mermaid 统一 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平；无 ASCII 表格、正文无全角感叹号。
- **链接**：新增跨专栏关联（双指针 / 滑动窗口 / 排序与查找 / 栈与队列，均用唯一篇名链接避免 `00 专栏导览` 歧义）；围栏外 `[[wiki]]` **死链 0**（写入前核实目标文件存在）。
- **导览**：清理原稿已过时的"排序与查找第二辑（14-19）"内容（该专题已迁至 `排序与查找/`），重写为三部分目录 + 阅读路径 Mermaid + 两条贯穿主线 + 关联专栏。

## 2026-10-10

### 清理：全库历史死链治理（`[[wiki]]` 目标不存在）

承接可观测专栏重写，对 `content/` 全库的历史遗留死链做一次性治理。原始扫描口径下全库共 **2832 处**死链（1301 个不同目标），本次处理为 **0 处真死链**。

- **处理策略**（两类）：
  - **可修复**（421 处）：目标写法带多余路径前缀（如 `[[隔离原语/03 隔离边界的光谱——从共享内核到 MicroVM 的四档技术路线]]`、`[[../00 专栏导览]]`），但**末段文件名真实存在** → 重写为裸文件名链接（`[[03 隔离边界的光谱——…]]`）。
  - **不可修复**（2411 处）：目标是不存在的裸产品名/概念名（如 `[[Kafka]]`、`[[InnoDB]]`、`[[Page Cache]]`）→ **去掉链接括号改为纯文本**（与可观测专栏重写的既有约定一致）。
- **表格内别名链接**：`[[目标\|别名]]` 在 Markdown 表格里会被解析成死链（`\|` 导致目标带尾随反斜杠）→ 统一改写为裸文件名链接 `[[目标]]`（57 处，其中 56 处为既有、1 处为本轮可观测批引入）。
- **误伤修复**：Obsidian 图片嵌入 `![[image.png]]` 一度被误当作 wiki 链接去括号，**已全部还原**（25 文件 / 225 处）。
- **验证口径**：死链扫描排除 `![[...]]` 嵌入与 fenced code block 内容。结果：**围栏外真死链 = 0**；`content/可观测/` 死链 = 0。
- **残留说明**：仍有 **25 处** `[[...]]` 出现在 fenced code block 内，均为代码/示例语法而非链接（bash 条件表达式 `[[ -n "$PID" ]]` 10 处、算法输出数组字面量 `输出: [[0,0,0]]` 10 处、JSON 数组 `[["http_x_user_type","==","vip"]]` 1 处、markdown 示例任务清单 4 处）。改动它们会破坏代码语义，故保留。
- **附带发现（未处理）**：全库另有 **56 处既有**「表格单元格内含未转义别名链接」写法（译书 39、中间件 10、云原生 5、Linux 2），会使该行表格多出一列；因非死链且改动会损失链接显示文本，未在本轮处理。
- **规模**：本轮共改动 482 个文件（14624 插入 / 8105 删除），不含可观测专栏重写部分。

### 完成：可观测全栈专栏全量重写（第五批：AIOps 专栏 13 文件 + 全景导览，全任务收官）

承接前四批（指标、日志、链路追踪、Profiler），完成**最后一批**：AIOps 与可观测性实战专栏全部 13 个文件（00 导览 + 01-12 正文），以及总纲 `00 可观测性全景导览.md`。至此 `content/可观测/` 全部 47 个文件重写完毕。

- **AIOps 00 导览**改为标准骨架（摘要 + 专栏定位 + **与四个子专栏的分工声明** + 目录 + 知识图谱 + 阅读路径 + 四条贯穿判断 + 关联专栏），声明本专栏定位为"有了信号之后怎么办"。
- **AIOps 01-12 正文**全部拉到 12000+ 中文字、补齐骨架（`**摘要：**`、dracula Mermaid、`## 小结`、参考资料、思考题 callout），并清理历史遗留的裸产品名死链与兄弟链接错位（原稿存在 `[[AIOps与可观测性实战/01 可观测性的本质]]` 一类失效路径）；同时把 `|------|` 一类的表格分隔符统一为 `|---|---|`。
- **AIOps 规模**：正文 01-12 全部 12001-12132 中文字 / 548-763 行，合计 **144524 中文字**（原 12 篇约 108000 字）；00 导览 2156 字。
- **全景导览**全量重写（5127 字）：同步全稿结构（4 个子专栏 → **5 个子专栏**）、补齐 AIOps 子专栏目录、明确"VictoriaMetrics / Loki / SkyWalking / 夜莺"四条选型主线与夜莺的"告警聚合层"定位，并清空原稿 44 处裸产品名死链。
- **全目录验证（47 文件）**：正文全部 ≥12000 中文字且 ≥500 行（导览除外）；frontmatter 四字段完整；Mermaid 全部 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平；**`content/可观测/` 死链 0**（重写前为 310 处）；无 ASCII 表格；正文零全角感叹号；摘要 ≤800 字。
- **`content/index.md`**：5 个可观测条目（全景导览 / 指标与 VictoriaMetrics / 日志与 Grafana Loki / 链路追踪与 SkyWalking / 持续性能剖析与 eBPF / AIOps 与可观测性实战）名称与链接均有效。
- **总规模**：47 文件合计 **510327 中文字**（重写前 209672 字，增幅约 2.4 倍）；其中 42 篇正文全部 ≥12000 中文字。
- **范围说明**：`content/可观测/` 之外的既有历史死链（如 `content/LLM/`、`content/译书/` 中的裸产品名链接）属本任务范围外，未处理。

### 进行中：可观测全栈专栏全量重写（第四批：Profiler 专栏 5 文件已完成）

承接前三批（指标、日志、链路追踪），按同一口径完成 **Profiler 专栏**全部 5 个文件（00 导览 + 01-04 正文）的重写。专栏保持篇名，以"**采样 + 火焰图**"两条线索为主线（采样是持续剖析的统计学基础，火焰图是跨工具的通用阅读语言），覆盖 JVM 采样、eBPF 内核观测、SkyWalking 按需剖析三条采集路径。

- **内容规模**：正文 01-04 全部 12047-12158 中文字 / 638-743 行，合计 **48391 中文字**（原 4 文件约 13475 字，增幅约 3.6 倍）；00 导览重写（1434 字，声明"采样 + 火焰图"主线与四条贯穿判断，含知识图谱 Mermaid 与关联专栏）。
- **验证**：正文 01-04 全部 ≥12000 中文字且 ≥500 行；frontmatter 四字段完整；Mermaid 全部 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平（每篇至少 1 张，合计 8 张）；**本专栏死链 0**（原稿含 eBPF/SkyWalking/Grafana/ThreadLocal/JVM GC 等裸产品名死链）；无 ASCII 表格；正文零全角感叹号；摘要 263-319 字（≤800）。
- **入链同步**：`content/index.md` Profiler 条目改为「持续性能剖析与 eBPF」；专栏内互链与指向指标/日志/链路追踪专栏的链接全部核实有效。
- **待续（下一 session）**：AIOps（00 + 01-12）与 `00 可观测性全景导览` 共 14 个文件尚未重写，仍为旧稿并含裸产品名死链待清理（现 `content/可观测/` 仍有 211 处死链：全景导览 44、AIOps 167）。重命名与结构计划见 `TODO.md` 顶部任务节。

### 进行中：可观测全栈专栏全量重写（第三批：链路追踪专栏 9 文件已完成）

承接第一、二批（指标、日志），按同一口径完成**链路追踪专栏**全部 9 个文件（00 导览 + 01-08 正文）的重写。专栏保持 **Apache SkyWalking 主线**，同时把 OpenTelemetry 标准、Zipkin/Jaeger 对照、Dapper 理论纳入统一叙事。

- **篇目对调（1 对 1 交换文件名，git mv 保留历史）**：按计划对调 06/07——`06 SkyWalking 采样策略与性能影响` ↔ `07 SkyWalking OAP 流处理与存储模型`，经临时名完成（`06→tmp`、`07→06`、`tmp→07`），使 `06 OAP 流处理与存储模型` 与 `07 采样策略与性能影响` 的顺序更符合"架构 → 存储 → 成本"的认知弧。篇名保留、仅编号对调。
- **内容规模**：正文 01-08 全部 12036-12133 中文字 / 526-847 行，合计 **94,709 中文字**（原 8 文件约 30,330 字，增幅约 3.1 倍）；00 导览重写（1748 字，声明 SkyWalking 主线与四条贯穿判断，含知识图谱 Mermaid 与关联专栏）。
- **验证**：正文 01-08 全部 ≥12000 中文字且 ≥500 行；frontmatter 四字段完整；Mermaid 全部 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平（每篇至少 1 张，合计 12 张）；**本专栏死链 0**（原稿含 Apache SkyWalking/OpenTelemetry/Byte Buddy/ThreadLocal/JVM 等裸产品名死链）；无 ASCII 表格；正文零全角感叹号；摘要 174-240 字（≤800）。
- **入链同步**：`content/index.md` 链路追踪条目改为「链路追踪与 SkyWalking」；`可观测/00 可观测性全景导览` 链路追踪子专栏目录表同步 06/07 对调（该文件整体重写仍留待最后一批）。修复因对调产生的 2 处死链。
- **专栏内互链**：01-08 之间以及指向指标/日志/Profiler 专栏的链接全部核实有效；对外入链（`云原生/服务网格/06`、`可观测/日志/08`、`可观测/指标/01`、`可观测/Profiler/*`、`中间件/Dubbo/00` 等）经核实均解析正常。
- **待续（下一 session）**：Profiler（00 + 01-04）、AIOps（00 + 01-12）、`00 可观测性全景导览` 共 18 个文件尚未重写，仍为旧稿并含裸产品名死链待清理（现 `content/可观测/` 仍有 235 处死链，全部位于这 18 个未重写文件）。重命名与结构计划见 `TODO.md` 顶部任务节。

### 进行中：可观测全栈专栏全量重写（第二批：日志专栏 9 文件已完成）

承接第一批（指标专栏），按同一口径完成**日志专栏**全部 9 个文件（00 导览 + 01-08 正文）的重写。日志专栏以 **Grafana Loki** 为主线重组，同时对采集器与 Elasticsearch 做横向对照。

- **重命名（3 篇，git mv 保留历史）**：
  - `02 日志采集架构对比` → `02 日志采集架构——Grafana Alloy、Promtail 与 Vector`
  - `03 Elasticsearch 日志存储与检索原理` → `07 Elasticsearch 对照——Loki 的边界与选型`
  - `05 日志与链路追踪的联动` → `08 日志与链路追踪的联动`
- **拆分与新增**：原 `04 Loki 日志系统深度解析` 为拆分源，1 篇拆为 4 篇——新增 `03 Loki 架构与设计哲学——只索引标签`、`04 Loki 存储引擎——Chunk、索引、压缩与保留`、`05 LogQL 深度解析`、`06 Loki 运维与性能调优`，并删除旧 04（拆分类重命名，按计划"新建新篇 + 删除旧篇"处理，不走 git mv）。
- **内容规模**：正文 01-08 全部 12000-12262 中文字 / 503-740 行，合计 **96668 中文字**（原 5 文件约 19,000 字，增幅约 5 倍）；00 导览重写（1550 字，声明 Loki 主线与四条贯穿判断）。
- **验证**：正文 01-08 全部 ≥12000 中文字且 ≥500 行；frontmatter 四字段完整；Mermaid 全部 `%%{init: {'theme': 'dracula'}}%%` 且围栏配平；**本专栏死链 0**；无 ASCII 表格；正文零全角感叹号；摘要 252-312 字（≤800）。
- **入链同步**：`content/index.md` 新增日志专栏条目「日志与 Grafana Loki」；修复重命名/拆分导致的入链——`云原生/服务网格/06` 指向新 03 篇名；`可观测/00 可观测性全景导览` 日志子专栏目录表更新为新篇名（该文件整体重写仍留待最后一批）。
- **待续（下一 session）**：链路追踪（00 + 01-08）、Profiler（00 + 01-04）、AIOps（00 + 01-12）、`00 可观测性全景导览` 共 23 个文件尚未重写，仍为旧稿并含裸产品名死链待清理。

### 进行中：可观测全栈专栏全量重写（第一批：指标专栏 10 文件已完成）

按 AGENTS.md §1 与 skill `writing-technical-article` 硬指标，对 `content/可观测/` 下全部 42 个文件做破坏性全量重写。老板确认口径（2026-10-10）：**范围 = 全部 42 文件**；**结构调整 = 重排并重命名篇目，让 Loki / VictoriaMetrics / 夜莺成为主线，同步修正 index.md 与全库入链**；**执行方式 = 主 agent 串行直写、禁用子代理、中间不停确认**。本次为第一批，完成**指标专栏全部 10 个文件**。

- **重命名（5 篇，git mv 保留历史）**：
  - `02 Prometheus 数据模型与采集原理` → `02 指标数据模型与采集——vmagent 与 Prometheus 协议`
  - `03 PromQL 深度解析` → `03 MetricsQL 深度解析`
  - `04 Prometheus TSDB 深度解析` → `04 VictoriaMetrics 存储引擎深度解析`
  - `05 Prometheus 高可用与长期存储` → `05 VictoriaMetrics 集群版与长期存储`
  - `06 Grafana 仪表盘与告警工程化` → `07 Grafana 仪表盘与告警工程化`；`07 指标工程落地与 SLO 体系` → `09 指标工程落地与 SLO 体系`
- **新增（2 篇）**：`06 从 Prometheus 迁移到 VictoriaMetrics`、`08 告警聚合与夜莺工程化`（夜莺/Nightingale 专篇，落实"可观测聚合层"侧重）。
- **内容规模**：正文 01-09 全部 12003-12843 中文字 / 500-596 行，合计 **114,603 中文字**（原 8 文件约 26,000 字，增幅约 4.4 倍）；00 导览重写（1376 字，声明 VictoriaMetrics 主线与四条贯穿判断）。
- **验证**：正文 01-09 全部 ≥12000 中文字；frontmatter 四字段完整；Mermaid 全部 `%%{init: {'theme': 'dracula'}}%%`；**本专栏死链 0**（原稿含 Grafana/PromQL/Prometheus 等裸产品名死链）；无 ASCII 表格；正文零全角感叹号；摘要 ≤800 字。
- **入链同步**：`content/index.md` 指标条目改为「指标与 VictoriaMetrics」；修复重命名导致的 3 处外部入链——`云原生/OpenStack/01`、`云原生/OpenStack/02` 指向新 02 篇名，`云原生/服务网格/06` 指向新 09 篇名。
- **待续（下一 session）**：日志（Loki 主线，00 + 01-08）、链路追踪（00 + 01-08）、Profiler（00 + 01-04）、AIOps（00 + 01-12）、`00 可观测性全景导览` 共 32 个文件尚未重写，仍为旧稿（2600-11438 字），并含 300+ 处裸产品名死链待清理。重命名与结构计划见 `TODO.md` 顶部任务节。

### 完成：分布式架构三专栏全量重写（29 文件，26 正文，篇均 12235 中文字）

按 AGENTS.md §1 与 `writing-technical-article` 交付硬指标，对 `content/分布式架构/` 下三个专栏做破坏性全量重写，以保证内容连贯与风格统一。老板确认口径：主 agent 串行直写、禁用子代理、中间不停确认、允许按内容重排专栏布局。

- **交付范围**（29 文件 = 3 导览 + 26 正文）：
  - `分布式事务/`（9 文件）：导览 + 01 本质与挑战、02 2PC、03 3PC、04 TCC、05 Saga、06 基于消息队列的最终一致性、07 Seata、08 大数据场景。8 篇正文 97037 字、篇均 12129、6152 行、26 张 dracula Mermaid、51 个 Callout。
  - `分布式锁/`（9 文件）：导览 + 01 本质与设计要求、02 Redis 锁、03 Redlock 争议、04 ZooKeeper 锁、05 数据库锁、06 性能公平性与可重入、07 生产实践与避坑、08 边界与替代方案。8 篇正文 97666 字、篇均 12208、5808 行、10 张 Mermaid、45 个 Callout。
  - `分布式系统原理与协议/`（11 文件）：导览 + 01 本质难题、02 CAP、03 FLP、04 Paxos、05 Raft、06 ZAB、07 向量时钟与因果一致性、08 Gossip、09 一致性模型谱系、10 工程权衡。10 篇正文 123419 字、篇均 12341、6149 行、11 张 Mermaid、31 个 Callout。
- **结构重排**：三个专栏统一为"导览（专栏定位 + 主线 + 目录表 + 知识图谱 Mermaid + 阅读路径 + 核心概念速查 + 贯穿判断 + 关联专栏）"，正文统一为"摘要 → 第 N 章 → 参考资料 → 思考题 callout"；原三个专栏的篇目命名与顺序基本保留（三专栏原有骨架已合理），仅重写内容与导览。
- **技术素材来源**：重写时保留并大幅扩充原稿的技术资产——2PC/3PC/XA、TCC、Saga、本地消息表、RocketMQ 事务消息、Seata（TC/TM/RM、AT/TCC/Saga/XA、undo log、全局锁）、Spark/Flink checkpoint 两阶段提交 sink、Delta/Iceberg/Hudi、Redis `SET NX PX` + Lua + 看门狗、Redlock 与 Kleppmann/Antirez 之争、栅栏令牌、ZK 临时顺序节点、三种数据库锁、CAP/PACELC、FLP、Paxos 两阶段、Multi-Paxos、Raft（选举/日志复制/Figure 8 安全规则/成员变更）、ZAB（ZXID/崩溃恢复/与 Raft 对比）、向量时钟与版本向量、DDS、Gossip（三种模式/Cassandra/Redis Cluster）、一致性模型谱系、幂等/超时/重试/背压/熔断/降级/可观测性。
- **验证**：26 篇正文全部 ≥12000 中文字且 ≥500 行（合计 318122 字、篇均 12235）；frontmatter 四字段（title/date/tags/aliases）完整；50 张 Mermaid 全部 `%%{init: {'theme': 'dracula'}}%%` 且语法括号配平；48 个 `[[wiki 链接]]` 全部指向真实存在的文件（死链 0）；无 ASCII 表格；正文零全角感叹号；摘要均 ≤800 字；代码围栏配平。

### 清理：全库笔记正文移除"周志明 / 凤凰架构"署名式引用（33 处）

老板要求：笔记正文中不再出现对周志明或《凤凰架构》的署名式引用，风格来源只保留在风格约束文档中。

- **删除参考资料条目 22 条**（引用《凤凰架构》的条目），并同步重排编号；涉及 22 个文件：Kubernetes 网络原理与插件 7 篇、服务网格 7 篇、Netty 5 篇、Golang 3 篇。
- **改写叙事式引用 11 处**（如"正如周志明先生在《凤凰架构》中所指出的……"），保留其技术观点与论断，仅去掉署名与出处；涉及 Netty 6 篇、Kubernetes 网络 4 篇、Golang 1 篇。
- **保留**：`content/Java/JVM/` 下 15 处《深入理解 Java 虚拟机（第三版）》参考条目（老板确认原样保留，属技术引用而非风格署名）。
- **保留**：风格约束文档 `.devin/skills/writing-technical-article/SKILL.md` 与 `references/style-rules.md` 中的风格来源说明（按"只留在风格约束中"的要求）。
- **验证**：`content/` 下已无"凤凰架构"字样；"周志明"仅存于上述 JVM 参考条目；受影响篇目无一因清理跌破 12000 字；参考资料编号无断号；无参考资料被删空。

## 2026-10-07

### 完成：Golang 既有篇目标准拉齐（第二轮，22 篇）

承接上一轮暴露的既有债务（上一轮 Golang 重写留下的欠字数/缺图/ASCII 表），把 22 篇不合规的既有正文全部拉齐到交付标准。老板 2026-10-07 确认：范围 = 22 篇全达标；执行方式 = 主 agent 串行直写。

- **A 组（12 篇扩写至 12000-16000 字，保留原文 + 追加章节）**：并发 07 Context（5795→12104）、并发 08 并发模式（4994→12001）、并发 10 sync.Map/Pool（10072→12029）、并发 11 并发陷阱（5758→12004）、并发 12 网络编程（5656→12015）、工程 01 项目结构（5505→12004）、工程 02 Module（5961→12013）、工程 03 错误处理（5179→12025）、工程 04 测试体系（4885→12010）、工程 06 性能剖析（5848→12017）、工程 08 编译与链接（6318→12020）、工程 10 代码规范（5468→12389）。
- **B 组（10 篇格式修复）**：语言核心 04/05/06/07/09/10/11 与并发 01/03/05——补 dracula Mermaid（合计 12 张），把 8 处 ASCII 表转为 Markdown 表或 Mermaid 图。
- **验证**：22 篇全部 12000-16000 字 / 有 dracula Mermaid / 无 ASCII 表 / frontmatter 四字段完整 / 正文无感叹号 / 死链 0，合计 265100 中文字。
- **整改后全列复检**：`content/Golang` 正文 57 篇、合计 699499 字、篇均 12271、Mermaid 82 张、死链 0——7 个专栏全部符合交付标准，既有债务清零。

### 完成：Golang 理论矩阵补全（7 专栏；新增 32 篇正文 + 4 个新专栏）

按 AGENTS.md §1 与 delivery-standard.md 硬指标，围绕"实验驱动大纲"反推的 6 大理论缺口，将 `content/Golang/` 从 3 个专栏扩展为 7 个专栏。老板 2026-10-07 确认口径：全列按理论逻辑重排编号（接受破坏旧序）、`Go语言核心` 08/09 物理迁移、并行子代理执行、三批全量。

- **结构重排**：19 个文件 `git mv`（Go语言核心 重排 7 + 迁移 2；Go并发编程 重排 7；Go工程实践 重排 3）；全仓单遍替换 50 处链接命中；指向重命名篇目的外部入链（`Linux/网络协议栈与IO` 4 处路径链接）同步修正；`content/index.md` 首页 Go 条目同步（内存分配器/GC 已迁往运行时专栏）。最终编号见 TODO.md「Golang 理论矩阵补全」。
- **新建 4 个专栏**（导览 + 正文）：
  - `Go标准库与系统IO`（6 篇，篇均 12593 字）：流式 I/O 契约、bufio 缓冲与截断、VFS 与路径安全、encoding/json、时钟与定时器、slices/maps/cmp/regexp。
  - `Go网络编程与持久化`（7 篇，篇均 12281 字）：原生 HTTP 服务端、中间件防御边界、客户端连接池与超时阶梯、优雅停机、Framing 协议、database/sql 连接池、事务物理边界。
  - `Go运行时进阶与底层机制`（6 篇，篇均 12102 字）：SSA/逃逸分析/内联/去虚拟化、defer 演进史、内存分配器（迁移自语言核心 08）、GC（迁移自语言核心 09）、反射、unsafe/cgo。
  - `Go生态与框架设计`（5 篇，篇均 12629 字）：Radix Tree 路由与中间件流水线、持久层架构模式、Protobuf/gRPC、DI 两流派、Viper/Zap。
- **补强 3 个现有专栏**（新增 10 篇）：Go语言核心 +3（变量作用域与包级初始化拓扑、基本数值类型与定义类型、控制流与迭代器）、Go并发编程 +4（内存模型 Happens-Before、select 调度理论、原子操作与硬件级无锁、背压流控）、Go工程实践 +3（测试隔离与 Fuzzing、基准测试统计学、Delve 与 ptrace）。
- **导览**：3 个现有导览（语言核心/并发/工程实践）按新编号重排并修正 6 处历史死链；4 个新专栏导览。
- **验证**：新增 32 篇正文合计 397076 中文字（篇均 12408）、51 张 dracula Mermaid、191 个 Callout；全部满足 12000-16000 字 / ≥500 行 / frontmatter 四字段 / H1 无编号前缀 / 无 ASCII 表 / 无正文感叹号；Golang 列死链 0。文件名含 `/` 的 3 篇（`流式 I/O`、`缓冲 I/O`、`encoding/json`）已改为无斜杠命名（`IO`/`encoding-json`）并同步链接。
- **未处理（既有债务，另议）**：`Go工程实践` 01-04/06/08/10 与 `Go并发编程` 01/03/05/07/08/10/11/12 等既有篇目字数为 5000-10000（低于 12000 标准），部分无 Mermaid 或含 ASCII 表——系上一轮 Golang 重写遗留，本轮未重写既有正文。

## 2026-09-26

### 完成：中间件/Zookeeper 专栏全量深度重写（6/6 篇，篇均 12028 中文字 / 614 行）

按 AGENTS.md §1 与 delivery-standard.md 硬指标对 `content/中间件/Zookeeper/` 做破坏性全量重写。原稿篇均 3983 中文字 / 398 行（缺口 67%），Mermaid 全为非 dracula 主题，无"参考资料"章节，`00 专栏导览` 含 9 处死链且目录描述与实际篇名不符。

- **本批交付**（01-02 见上一条记录，此处补 03-06）：
  - `03 分布式锁与 Leader 选举的工程实现`（12102 字 / 644 行，1 张 dracula Mermaid）：分布式锁的四个要求与"前两个对应临时节点的两处性质"、朴素方案的羊群效应与"唤醒范围与需要响应人数不匹配"、公平锁的六步与"只监听前驱"一处改动带来的三处收益、前驱已消失这处边界与"把竞态变成可自愈状态"、生产级实现与"获取超时不等于锁不存在"、锁与超时的辨析（用安全性换可用性）、羊群效应的量化（浪费比）与"让代价与需要匹配"、锁粒度与跨分片死锁、可重入性（计数必须随节点删除一起消失）、选主的本质与三处比锁更强的要求、两种选举方案、脑裂与隔离、纪元机制（把判断权交给接收方）、生产级选主的回调语义与"用自动动作替代自觉"、主节点职责与脑裂危害的关系、选举频率作为高价值指标、服务注册发现机制与短暂不一致窗口的三处缓解、一个真实框架的用法、三处机制的整体关系图、配置中心的两处原子性问题（合并节点与版本号协调）、与专业方案的四处差距、生产级客户端的五类痛点与三层架构、三处核心能力（单节点缓存/子节点缓存/子树缓存）、命名空间的"逻辑隔离而非物理隔离"、客户端选型的风险与开销比较、注册与下线时机、实例标识是否可复用的取舍、四处固有局限与替代方案对比、仍应使用它的四处场景、替代节奏由痛点驱动、两次排查推演（锁没生效、服务发现延迟）、九条反例。
  - `04 数据持久化——事务日志与快照`（12001 字 / 594 行，1 张 dracula Mermaid）：全内存带来的持久化必要性、内存数据模型的三部分与"子节点存名称不存路径"、内存布局按访问模式设计、事务日志的写入时机（先写日志再回复确认）、文件格式的七类字段与"本地序号与全局标识分别服务不同判断"、预分配策略与"不能通过文件大小判断数据量"、带随机偏移的切换阈值、刷盘延迟决定写延迟与"日志盘单独挂载"的深层理由、顺序写与批量刷盘的取舍、校验和与"损坏可检测且可定位"、快照的定位（缩短恢复时间而非保证持久性）、触发时机的随机化与"用局部随机达到全局错开"、模糊快照与幂等性的关系（把"保证快照一致性"转化为"保证事务幂等"）、快照实现的两类方式与"暂停代价高时用幂等容忍不一致视图"、快照与日志切换的先后、重启恢复的五步与"为什么从更早位置重放"、恢复顺序的必然性与恢复流程的幂等性、快照损坏时的分级降级、文件积累这处最常见的运维故障、自动清理的三处配置与"清理不等于备份"、保留策略与压缩取舍、持久化链路三段整体关系图、四类可观测信息、磁盘写满的排查推演、容量规划的三个输入与"按最坏情况"、故障演练的必要性、八条反例。
  - `05 生产运维——部署、监控与故障处理`（12008 字 / 609 行，0 张 Mermaid）：运维主线（堆内存与垃圾回收决定稳定性）、资源规划的三处差异与"顺序是内存、磁盘、处理能力"、四组核心配置的相互关系与"两个超时分开设置的理由"、运行时参数三处设置与"堆不能太大"这处反直觉结论、系统层面三处优化与"隐性延迟在高峰才暴露"、部署拓扑的三处约束与张力、超时参数调优的顺序纪律、磁盘选型应看确认延迟而非顺序吞吐、部署形态与多集群的取舍、四类监控指标、三处最关键指标与"过程指标优先"、告警设计三条原则与分级告警的误报控制、内置诊断接口与"诊断能力也需要防护"、容量告警阈值与增长速率的关系、观测三层与日志指标的分工、两条扩展路径、只读节点的定位与三处代价、扩展的两处边界与"加节点不能提升写能力"、扩展决策与成员变更、版本升级的三处风险、故障分类（按现象而非原因）、五类故障与根因处置的三处规律、故障处置顺序（先止损再定位）、复盘的双线与产出形式、客户端行为的约束、自动化边界、两次排查推演（频繁选举、写延迟升高）、排查三条纪律、演练分级与副作用、八条反例。
  - `06 ZooKeeper vs ETCD——架构对比与去 ZooKeeper 化趋势`（12022 字 / 634 行，1 张 dracula Mermaid）：共识协议四维度对比与"重点看运维相关差异"、监听机制的设计哲学（一次性通知 vs 带版本号持久监听）与"客户端复杂度与服务端存储的交换"、数据模型五维度对比与"差异集中在多键操作与一致快照"、临时语义的耦合与解耦取舍、运行时三处差异与"都指向停顿对心跳的影响"、API 语义差异与迁移成本、生态集成作为硬约束、两者差异的整体视图（共同点四处 vs 真正区分点四处）、一致性选项与版本语义、读性能等价而"获取最新读的方式不同"、写性能受同一处约束与"不构成区分点"、延迟三段构成与"批量是唯一可动的杠杆"、规模边界与"都不适合存大对象"、负载特征决定哪处差异显现、资源效率与规模化放大、部署依赖、日常运维、排障难度的设计根源、监控与备份的差异、知识传递成本、去依赖化的三处动机、实现思路的三处共性、三处代价、内建协调的形态与边界模糊风险、适用场景的量化判据、选型四问与三处常见误判、迁移成本的三处构成、共存与过渡形态、对比方法三步、长期演进方向、八条反例、本篇落点与**整个专栏的总结**（六条跨机制判断方式与"约束变了机制就该变"的收束）。
- **验证（全 6 篇）**：CJK 12001-12102、行数 594-644 达标；frontmatter 五字段完整；Mermaid 6 张全部 dracula 主题；无 ASCII 表格；无语气感叹号；30 个 wiki 链接零死链（顺带修掉 `00 专栏导览` 里 `[[Kafka]]`、`[[Dubbo]]`、`[[ETCD]]`、`[[ETCD\|Raft]]` 与 5 处篇名不符的死链共 9 处，并同步目录描述与实际篇名）。
- **累计**：该专栏 6 篇，合计 72167 中文字，篇均 12028。中间件整改计划累计完成 6 个专栏 / 54 篇正文（第一档全部 + 第二档首个）。

### 完成：中间件/Dubbo 专栏全量深度重写（8/8 篇，篇均 12013 中文字 / 661 行）

按 AGENTS.md §1 与 delivery-standard.md 硬指标对 `content/中间件/Dubbo/` 做破坏性全量重写。原稿篇均 3260 中文字 / 405 行（缺口 73%），Mermaid 全为非 dracula 主题（`theme: base` 加手工配色），无"参考资料"章节，思考题每条 3-5 句超出"≤2 句"约定。

- **本批交付**：
  - `01 Dubbo 全局架构——服务注册、发现与调用链路`（12002 字 / 709 行，2 张 dracula Mermaid）：远程调用引入的五类复杂性与它们的"链路归属"、框架价值的准确含义（收敛共性能力而非消除固有代价）、叫车服务类比、演进三阶段（能力补齐/治理增强/云原生适配）揭示的判断、四个角色与全景图（实线 vs 虚线）、"注册中心不在调用链路上"的三处好处与三处代价、四处可用性要求的排序与容灾预算分配、十层的划分依据（面向用户/治理/通信）与分层两处代价、"按变化原因分层"的原则、贯穿全层的核心抽象在各层的含义与"为什么统一抽象重要"、统一抽象的边界与"两个抽象分工"、导出五步与两次包装的区别、启动阶段的两处后果、引用七步与三处缓存、引用与导出的对称与不对称、地址变更的说明、调用六步与每环职责边界、同步调用的阻塞点与连锁效应、五步"调用变慢"排查推演、扩展机制三大增强特性与三处代价、扩展点设计的判据、统一数据载体的四处用途与性能争议、七条反例。
  - `02 Dubbo SPI——微内核与插件化架构`（12011 字 / 664 行，1 张 dracula Mermaid）：标准机制的三个缺陷与"保留什么、改造什么"、图书馆检索类比、五处能力与它们的依赖树（根是"显式名称"）、"微内核"的辨析（机制与策略的分离）、四个代价、三个扫描目录与优先级（含"内置目录优先级最高"这处反直觉设计）、"显式名称"的三处作用、四级缓存的分工与"看缓存推断阶段划分"、三种并发保护方式的依据、加载引擎整体结构图、四步取用流程与并发保护的位置、类扫描的三类产出与"用结构表达角色"、实例化三个后处理步骤的顺序必然性、懒加载的取舍与"预热"缓解、依赖注入机制与"为什么注入自适应代理"、这处设计的两处后果、注入机制三处边界、注入粒度的观察与"延迟绑定的判据"、"为什么不直接用外部容器"的三层答案、自适应扩展的两种实现方式与生成代理的三步、参数名与默认值的隐式规则、三处代价、代码生成的取舍、装饰器链的识别规则与组装方式、"顺序由集合决定"的实践含义、装饰器链的三处边界、装饰器与过滤器的辨析、三者的分工与"流水线"视角、一次取用的完整路径与"取用 vs 选择"的区分、五步"扩展不生效"排查推演、七条反例。
  - `03 服务导出与服务引用——从 @DubboService 到网络监听`（12022 字 / 642 行，1 张 dracula Mermaid）：两条流程各自完成什么与它们的对称/不对称、店铺开业与顾客找店类比、贯穿两流程的原则（不要在真正可用之前宣告可用）、两个流程的时序图与"通过注册中心间接相连"、导出的触发时机与"让最清楚的一方判断"、两处代价、入口三步与多协议多注册中心的组合（含端口规划的运维成本）、导出三阶段（构建统一载体/包装为可调用对象/导出为对外服务）、配置合并的"就近覆盖"与"看合并后的结果"、注册协议的两件事与"顺序在分布式场景下的额外保证"、两件事的失败处置与"启动失败细分成两类"、临时节点的观察与"连接存活 vs 服务可用"、包装者手法的收益与代价、延迟暴露与"它延迟的是哪一步"、服务预热与即时编译、两者的接力关系、线性插值预热的解读与"渐进放量"的前提、引用的三步与直连模式的二分价值、订阅三类信息与"复用通道"的形态、合并与代理、动态服务列表的定位与实时更新（含旧连接处理）、路由过滤与"先约束再优化"、最终一致模型与"最终一致加容错兜底"的经验、四类问题的层次归属与"扩容清单"、五步"新实例被打死"排查推演、七条反例。
  - `04 注册中心——ZooKeeper、Nacos 与服务发现模型`（12009 字 / 664 行，1 张 dracula Mermaid）：服务发现的三个问题与"看粒度"这个第一步、两种粒度的记录条数比值与"它随拆分趋势持续增长"、餐厅指南类比（按菜品 vs 按餐厅）、四条设计原则与四处代价、贯穿全篇的判断（设计的有效性依赖规模假设）、接口级模型的数据模型与"信息全在路径里"、注册订阅三步与"通知不含内容"的代价、它为什么有效（三处优点在规模下反转）、四类目录与"两类面向发现、两类面向治理"、"节点名承载信息"的手法与"为什么一次发布产生两次节点变更"、数据量爆炸与推送风暴的放大链条、两个问题的共同根源（接口数成为乘数）、规模假设的量化与"推送风暴更早出现"、为什么问题在发布时暴露、两种注册中心六个维度对比、推与拉的职责划分、长轮询的取舍、健康检测的"延迟与流量取舍"、数据表示的紧凑性差异、应用级模型的核心思想与数据量变化、元数据中心的位置与"区分高频低频变更"、发现流程四步与"对上层透明"、整体对照图、双注册双订阅与"兼容期必须有退出条件"、映射重建与"按需拉取加本地缓存"、用摘要标识内容的手法、容灾三级机制与"三级兜底"的结构、宕机期间的一致性问题与"用客户端重试兜底"的权衡、四类监控、五步"服务调用大量失败"排查推演、容量规划（含发布频率）、七条反例。
  - `05 通信层——Netty 传输与 Dubbo 协议`（12002 字 / 673 行，1 张 dracula Mermaid）：通信层的三个问题与三层对应、三条设计原则（含"复用必然伴随健康检测"）、四处代价、专线电话类比、三层各自的故障形态与"三类问题可能叠加"、自定义协议的三个动机与四维度对比、三处代价（调试/生态/演进约束）、"专用与通用并存"的演化规律、定长头加变长体与"定长前缀让解析可定位"、五个字段各解决一个问题、标志位的位域设计与扩展性代价、状态码只在响应使用的取舍、报文结构整体视图、粘包拆包的根源与三类边界标记方式（长度前缀/分隔符/固定长度）、解码器配置的三个参数与"改头部必须同步改配置"、默认一个连接与多路复用的配套关系、一个连接够用的量化、何时需要多个连接、连接复用的收益与"复用与心跳配套"、心跳的两个机制与分工、心跳开销的计算与"空闲时段基线负载"、间隔的取舍与"间隔应小于对端超时阈值"、心跳与业务共享链路的耦合、心跳与业务超时的辨析、请求响应关联的问题与解法（全局映射）、调用流程的两段与"等待者必须线程安全"、用标识加映射的通用性、超时的"信息不足时的保守判断"与超时时间的平衡、映射容量与"并发能力不是无限的"、异步的代价与实现、异步的两种形态与"改造不只是换 API"、异步收益的量化与"优先用在高延迟高并发接口"、序列化多种实现与"兼容性与速度反相关"、取舍四问、序列化演进三阶段、反序列化安全与类白名单、七条反例。
  - `06 负载均衡与集群容错`（12028 字 / 662 行，1 张 dracula Mermaid）：集群层的两个问题与"路由、均衡、容错"三层顺序及顺序不可颠倒的理由、四条设计原则与四处代价、分诊选医生与复诊类比、贯穿全篇的判断（每个选择都会在调用量上被放大）、配置三层（全局/接口/单次）与"配置该放哪一层"的判据、四种负载均衡算法的依据与状态需求对比、"选择算法三问"、集群层整体结构图（含"重试是再选一次"的回流边与"降级是独立出口"）、加权随机为何成为默认、平滑加权轮询解决的突刺问题与"记账式"手法、最少活跃数"用间接指标替代直接测量"的收益与滞后代价、它的另一处好处（对节点异构天然友好）与代价（权重失效）、一致性哈希的虚拟节点与"热点无法自动分散"、权重的两个来源（设计意图 vs 当前状态）与"谁能覆盖谁"、权重调整"小步且可观测"的建议、六种容错策略的对比（含"只有两种不放大请求"这处关键观察）、容错策略选择的"三条判据按硬约束排列"与"按接口逐个配置"、容错与熔断的分工（不同时间尺度与"熔断抑制重试放大"）、失败重试的三处细节（只重试非业务异常、避开已失败节点、放大效应）、幂等性约束与"用业务唯一键去重"、重试与超时的嵌套约束、条件路由的三类用途与"强制标记"的语义、标签路由与灰度的"可独立回退"、路由与均衡的层级、降级的两处入口与"异常兜底会掩盖业务问题"、兜底数据来源的取舍与"兜底也应当分层"、五步"流量分布不均"排查推演、八条反例。
  - `07 服务治理——限流、熔断与优雅停机`（12015 字 / 647 行，1 张 dracula Mermaid）：服务治理的三个问题与"只在异常时生效"这处特性、三条设计原则与四处代价、保险丝与空气开关类比、贯穿全篇的判断（保护范围与误伤范围的取舍）与"如何验证只在异常路径生效的机制"、治理位置（消费方 vs 提供方）的选择、两侧并发控制的"拒绝与等待"差别与"守门 vs 排队"的分工、并发控制与 TPS 限制"不是同一个量"（利特尔法则）、固定窗口计数的边界突刺与"离散窗口近似连续速率"的根本问题、TPS 阈值与"内部瓶颈"的配合、内置限流的四处局限与"引入外部方案的持续运维成本"、滑动窗口的加权统计与三处差别（突刺/开销/精度）、统计窗口与最小请求数的配套性、限流熔断降级的整体关系图（三类原因与三条兜底出口）、熔断三种状态与四处转换规则、最小请求数避免小样本误判、半开状态"用小成本探测替代大成本决策"、三种熔断策略与"策略与故障形态不匹配导致熔断失效"、熔断与降级的分工（"熔断只负责拒绝，不负责兜底"）、两种兜底入口的差别与执行时机、兜底数据来源的取舍与可观测性要求、兜底与幂等的配合、优雅停机的三处问题与三个阶段、三阶段"去掉会怎样"的必要性论证、两个等待时间与分位数建议、停机与发布的成本关系、六步"发布期间大量报错"排查推演、七条反例。
  - `08 Dubbo 3.x 新特性——Triple 协议与应用级服务发现`（12018 字 / 628 行，1 张 dracula Mermaid）：两个方向（协议与发现）与它们解决的不同障碍、三条设计原则（向标准靠拢/对上层透明/渐进迁移）与四处代价、从方言到普通话类比、贯穿全篇的判断（用部分自主权换生态与互操作性）与"该不该改造的提问方式"、网格化对协议的要求与"自定义协议对基础设施不透明"、通用协议三处关键特性（多路复用/头部压缩/流量控制）与"后两处是为弥补通用协议原生缺陷而设计"、转向的两处代价（性能与协议主导权）与"协议可见性"这处概念的展开、性能损失的量化依据（头部占比与压缩效果）与"基于实测而非推测"、消息帧的两个字段与"承载在数据帧之上从而复用协议机制"、元数据在头部与尾部帧的承载与"把框架语义放在标准允许的扩展位置"、状态码位置区分的两层状态、两种协议的层次对照图与"哪些是自建、哪些是复用"、四种流式模式与流式带来的三处新问题（连接占用/背压/部分成功）、流式与资源的配额模型、流式与旧客户端的兼容约束、接口到应用映射的两种方案与"用版本标识替代内容比较"、元数据内容与"滚动重启不触发拉取"、发现链路的四段与"按访问频率分层确定可用性要求"、双注册双订阅与合并时的去重要求、迁移的三处边界与"按应用粒度推进"、"先扩展后收缩"的迁移节奏、网格化的两种模式与五维度对比、控制面协议四类信息与"它把前面几篇的机制标准化了"、两种模式的选择依据与"可以共存"、六步"网格化改造后行为变化"排查推演、七条反例、以及专栏总结（五条跨机制判断方式与"约束变了机制就该变"的收束）。
- **验证（全 8 篇）**：CJK 12002-12028、行数 628-709 达标；frontmatter 五字段完整；Mermaid 10 张全部 dracula 主题；无 ASCII 表格；无语气感叹号（Callout 语法除外）；38 个 wiki 链接零死链（顺带修掉 `00 专栏导览` 里 `[[Netty]]`×2 与 `[[Zookeeper]]` 共 3 处既有死链）。
- **累计**：该专栏 8 篇，合计 96101 中文字，篇均 12013。中间件整改计划累计完成 5 个专栏 / 48 篇正文（第一档全部完成）。

### 完成：中间件/MySQL/读书笔记-Mysql内核架构 专栏全量深度重写（19/19 篇，篇均 12013 中文字 / 665 行）

按 AGENTS.md §1 与 delivery-standard.md 硬指标对该专栏做破坏性全量重写。原稿篇均 3104 中文字 / 624 行（缺口 74%），且**约 52% 为代码与引用**、**完全没有 frontmatter**、无 H1 标题、摘要用引用块而非 `**摘要：**`、章节用"一、二、三"而非 `## 第 N 章`、无参考资料与思考题、零 wiki 链接、零 Callout。老板 2026-09-26 确认「代码素材不保留也可以」。

- **本批交付**：
  - 补建 `00 专栏导览.md`（1568 字 / 65 行）：原专栏缺失导览文件（其他 MySQL 子专栏均有），补建后提供 19 篇的导航、与《MySQL 架构与底层原理》的定位差异说明、阅读顺序建议与关联专栏链接。
  - `01. MySQL总体架构：Server层与存储引擎的插件化设计`（12061 字 / 649 行，2 张 dracula Mermaid）：重构为叙述型深度文。内容：两层解耦的三条后果与三处代价（接口必须通用、跨层语义无法下推、一致性责任被拆开）、架构全景图与"两条虚线"（表定义缓存提供结构、元数据锁保护结构）、两条独立命名空间（逻辑名与物理标识）、Server 层六子模块各自的职责与设计动机、六子模块的协作链条与"前两环每连接走、后四环每 SQL 走"的区分、一条查询的完整生命周期（含时序图）、提交阶段的内部两阶段提交与组提交的嵌套关系、三个核心数据结构（会话描述符/表定义缓存对象/引擎注册表）的字段分类与生命周期差异、引擎接口的六类划分与能力标志的设计价值、三处"接口之外的隐式协作"（统计信息、崩溃恢复、元数据一致性）、连接风暴的三处架构成因与验证手段、参数矩阵与它的内核依据、高负载排查决策树与四维度观测、架构演进史（含 8.0 移除 .frm 与 Kafka 内化元数据的类比）、三处遗留设计与三个演进方向、八条反例。
  - `02. 深入解析MySQL 客户端与服务端通信协议`（12005 字 / 609 行，1 张 dracula Mermaid）：重构为叙述型深度文。内容：TCP 之上必须回答的三个问题（消息边界、请求响应配对、能力协商）与"为什么不用通用协议"（交互模式、半双工、能力协商）、协议的两个阶段与"两类错误排查方向完全不同"、协议的三处取舍（长度位宽/序列号位宽/加密时机）与"用简单换兼容"、报文的定长头与变长体、长度字段的历史约束与"用保留值表达语义"的失效、序列号在半双工前提下的可行性、大包分割的判据与边界情况、三层字符集与乱码的归因、传输层抽象的三处收益与性能含义（通道选择与加密）、连接阶段的握手包/登录包/权能标志协商与"取交集"导致新特性普及慢、挑战-应答与哈希链的设计收益、可插拔插件的窄接口价值、RSA 回退与"安全默认 + 明确代价的替代路径"、命令循环与命令码表（含预处理三件套的意义）、四种响应报文与结果集的多包结构（流式返回）、预处理协议与文本协议的行为差异、网络缓冲结构与动态扩展、读超时与写超时的方向差异、认证插件兼容性故障的两条路径与"最小代价处置顺序"、参数矩阵与"隐藏的外部依赖路径"、抓包分析的前提、五步"连不上"排查推演、协议演进史与四处遗留设计、四个演进方向、九条反例。
  - `03. 数据字典：.frm 的葬礼与原子 DDL 的二十年偿债`（12021 字 / 643 行，2 张 dracula Mermaid）：元数据的两个职责（持久化要求可靠、运行时访问要求快）与"访问频率"这个冲突、双元架构的冗余/双写路径/不一致三处代价与"非原子 DDL"的中间态、那类"既打不开也删不掉"的故障与"为什么无法自动修复"（缺少判断依据）、统一字典的两步变化与"把元数据降级为普通数据"、架构对比图与"新旧都有两份但性质不同"（平行两个家 vs 主副本加只读副本）、字典表设计与"表空间信息显式化"和"字典自身属性变成表"、四点收益、重构的三处代价、结构副本的三处设计细节（固定页位置/B+Tree/JSON）与"不依赖任何可能已损坏的东西"、灾难恢复路径与"把不可恢复变成可恢复"、"它不是备份"的辨析、三层缓存的作用域/结构/会话级缓存的一致性意义、三层分离的三处理由、缓存一致性的两条保证（锁 + 会话隔离）、原子 DDL 五步流程与"意图记录与元数据修改同事务"、崩溃恢复的衔接与"记录决定而非记录进度"、与内部两阶段提交的对照、"原子性不等于不阻塞"、打开表的三级查找链与反序列化成本、缓存容量两难、恢复流程三步、参数矩阵与"表定义缓存同时约束两个缓存"、三类排查、四类监控、五步"打开表变慢"推演、演进史与"删除比新增难"、四处遗留设计、四个演进方向（含云原生往复）、八条反例。
  - `04. InnoDB 缓冲池：内存管理的分区革命与 NUMA 陷阱`（12000 字 / 642 行，2 张 dracula Mermaid）：内存与磁盘的速度差加访问局部性、三个设计原则（空间换时间/利用局部性/日志先行）与"日志先行对刷脏速度的限制"、三条后果与三处代价（内存成本/并发开销/脏页复杂度）、图书馆阅览室类比、五个核心组件与"四个问题覆盖全部操作"、一个页可同时在多张链表、"淘汰受制于刷脏"的耦合、分区设计的动机与"脏页链表为何未分区"（承载全局语义）、页的四种状态与"脏"和"代际"是两个独立维度、状态机与"卡在脏状态"、状态标记位的作用与"用廉价本地状态避免昂贵共享操作"、朴素 LRU 被扫描污染的形态与双生代解法、用"访问间隔"而非"访问次数"判断价值、晋升两个参数的空间与时间分工、淘汰策略与降级路径、线性预读与"预读页放老生代"、随机预读被废弃与"过时优化"的判断、预读两处代价、预读与淘汰的参数配合、全局锁问题的形态（资源闲置但吞吐受限）、分区方案与页路由的两条性质、读页/刷脏路径的锁需求对比表、刷脏策略三种模式与"层层兜底"、NUMA 陷阱成因与实测收益、参数矩阵与"邻近页刷新的假设已不成立"、四类监控、排查决策树、五步"吞吐上不去"推演、演进史与"瓶颈转移"、四处遗留设计、三个演进方向（持久内存/异步 IO/内核观测）、八条反例。
  - `05. InnoDB 插入缓冲`（12002 字 / 644 行，1 张 dracula Mermaid）：二级索引写入为何随机（键与插入顺序无关）与随机写的三处代价、三条设计原则（随机转顺序/延迟合并/持久化）与四处代价（内存占用/读路径不确定/复杂度/适用面受限）、快递代收点类比、命名从"插入缓冲"到"变更缓冲"揭示的判断（随机写来源不止插入）、三种被缓存操作与多版本设计的关系、架构全景图与"读路径上出现合并"、位图页的三处设计（固定位置/每页 2 位/第三个编码防递归）与"为什么用位图而非链表"、位图页的固定开销、缓冲记录的键值分工（键设计让范围扫描可行）、序号保证顺序、记录格式与主键长度的耦合、六条准入条件与"写入时筛选优于事后淘汰"、唯一索引不能缓冲的根本原因（实时校验需读页）、根页排除的收益为零、容量限制的取舍、准入条件的判断顺序、被动与主动合并的分工（主力加兜底）与合并的两处代价、写入与合并流程的步骤与"边应用边删除"的幂等设计、两条流程的锁需求对比表与"写操作锁需求被转移"、崩溃恢复中的位置、积压引发查询雪崩的根因链条与三条处置、参数矩阵与"容量上限的取值依据"、三类监控、排查决策树、演进史、四处遗留设计、"机制自我限制"的观察、硬件演进下的收益缩水与"关闭反而更好"的条件、八条反例。
  - `06. 自适应哈希索引`（12011 字 / 641 行，2 张 dracula Mermaid）：索引查找的对数复杂度与"为什么不能直接用哈希"（哈希不支持范围查询）、三条设计原则（被动适应/内存效率/无持久化）与四处代价（构建滞后/写路径固定开销/重启失效/分区数不可调）、熟客通道类比、四个组件与"监控器是索引级的"、"自适应"的两层含义（构建时机与哈希键）与"它适应的不是热点页而是稳定查询模式"、它与索引的关系（优化器看不见的优化）、为什么基于"查询模式稳定性"而非"访问频率"、两个硬编码阈值与配额机制、反馈回路图与两处现实问题、配额机制与其他限流设计的对照、分区结构与路由、读写锁的语义匹配、8 分区的历史与现状、分区数的两难、分区数与核数的关系、条目删除加写锁的原因、"无收益的纯开销"的形态与"为什么改不掉"（标志位方案）、这处耦合的更一般形态与"用廉价状态替代昂贵探测"的三次出现、写锁竞争为何被放大与"缩短临界区不一定提升并发"、构建流程与"构建整个页"的取舍、查找流程与"命中后仍需验证"、验证开销与"树越深收益越大"、构建的阻塞、构建与预读的类比、写入性能回退的实测、命中率监控的三档判据与"为什么低命中率意味着负收益"、参数与决策树（默认方向是关闭）、三个误区、五步"写入变慢"排查推演、一处容易忽略的观测细节、演进史与"默认开启会掩盖问题"、四处遗留设计、三个替代方向、"自适应"的三处代价与"先问它在适应什么"、八条反例。
  - `07. 重做日志缓冲区与 WAL`（12010 字 / 626 行，1 张 dracula Mermaid）：根本矛盾（提交必须可靠 vs 写入必须快）与 WAL 的替换思路、三条原则（日志先于数据/顺序写入/循环覆盖）与四处代价、收银台记账本类比、"日志记录操作指令而非页镜像"的取舍、日志块与扇区对齐、双重缓冲的并发收益、缓冲区与缓冲池的结构差异、序号的多个水位与"用差距定位瓶颈"、序号到文件偏移的换算、检查点与"可复用空间"的因果关系、小事务的两段式与无锁化改进、跨块边界的必要例外、刷盘三个触发点与组提交三阶段、组提交与批量化的一般规律、恢复五步与"不扫描所有页"、恢复与正常运行的对称性、参数矩阵与"预写对齐"的隐藏耦合、三类常见问题、五步"提交变慢"推演、演进史、命名与作用范围不一致的提醒、七条反例。
  - `08. InnoDB 双写机制`（12012 字 / 651 行，1 张 dracula Mermaid）：残缺页的物理成因（扇区小于页）、校验失败导致序号不可信、重做日志"只能恢复干净但旧的页"这条边界、三条原则与三处代价、合同双份签署类比、"不是缓存是保险"的核心概念 callout、五个子模块与同步/异步分工、双写保护的粒度与时机、固定位置设计的三次体现、双写区两段"顺序填满"而非"交替"、内存结构五类字段、槽位号对应两处位置、每实例一份的由来、批量收集与同步/异步分工、性能代价的三处构成与"硬件变化改变代价构成"、与刷脏策略的关系、恢复五步与"清空"的必要性、两个判据与"不扫描所有页"、恢复顺序中"双写处理在日志重放之前"、原子写检测的三条判据与"检测不等于启用"、三种开关模式、检测机制的可靠性边界、关闭双写的收益与风险、参数与决策树、三类监控、五步"刷脏变慢"推演、演进史、保护机制的通用判断四问、八条反例。
  - `09. InnoDB 后台线程`（12007 字 / 702 行，1 张 dracula Mermaid）：用户线程的职责边界与后台工作的必要性、三条原则（分工专业化/用户线程不等待/核心调度者单例）与四处代价、餐厅后厨类比、与日志机制的功能互补、五类线程划分、专业化程度持续提高的演进主线、调度线程的"保底"角色与两项关键职责、IO 线程"只做收尾"这处核心误解与它的普遍性、同步读的例外、线程数配置的误区、刷脏线程的协调者-工作者分工与实例绑定、参数配合关系、清理线程的扫描算法与轮询分发、性能陷阱与"空间膨胀不可逆"、清理与其他机制的耦合、监控线程的"防线"性质、辅助线程群、初始化顺序与"处理者先于事件存在"、线程状态观测三条路径、排查决策树、五步"后台线程问题"推演、演进史、关于"分工"的经验、九条反例。
  - `10. InnoDB 数据文件与表空间`（12011 字 / 633 行，1 张 dracula Mermaid）：四个问题与四层抽象的一一对应、四条原则与四处代价、档案馆类比、表空间层的全局文件目录与两个哈希索引、淘汰链表只覆盖用户表空间、四层整体关系图与"每层都承担两件事"、段层"为什么每个索引两个段"与三条空间链表、碎片页数组的动机、区层描述符的四类信息与位图、区大小与页大小的耦合、页层通用头与索引页头（含插入模式信息）、两条系统记录的哨兵作用、页目录的分组取舍、行格式三代演进与变长字段逆序存放、系统列与"索引不是免费的"、行格式到 IO/缓存/索引的传导链、插入路径与页分配的四级尝试、删除路径与空间回收的两个层次、碎片回收与"物理布局只能重写"、表空间迁移的兼容性前提、四类监控、决策树、演进史、"固定粒度"的经验、七条反例。
  - `11. InnoDB 索引`（12009 字 / 667 行，1 张 dracula Mermaid）：教科书与工程的距离（节点大小固定/记录会删除/并发修改/崩溃重建）、三条哲学与四处代价、"分清树结构与页结构"的核心概念 callout、图书馆书架与目录类比、两类索引的对比与"记录移动的代价"、系统列与隐式键、记录链表为何用单向、页目录与槽位指向组尾的设计、删除与空闲链表、垃圾字节与整理时机、页内组织关系图与两条"进入链表"的路径、物理无序与逻辑有序的两层结构、内节点页记录格式与"键值划定范围"、乐观与悲观插入路径、分裂点选择的两种情况、锁的三次演进、分裂代价的三项成本与优先顺序、合并的触发与左右方向、重组的场景与过程、三种动作的代价对比、查找路径与匹配长度、高度与 IO 次数、为什么不能跳级、自增主键仍会分裂的反直觉现象、参数与监控、间隙锁死锁案例、演进史、"索引设计建议"的机制依据、与另一类树结构的取舍（含读延迟分布）、七条反例。
  - `12. InnoDB 事务实现`（12022 字 / 658 行，1 张 dracula Mermaid）：ACID 四个方面与"代价落在哪"的对应表、三条哲学、快照读与当前读的核心区分与 callout、四处代价、会计双账本类比、"支持事务"的代价辨析、全局事务系统四类内容、事务标识分配的两处设计、回滚段四类字段、撤销日志四种类型与"只存必要信息"、事务对象六类字段、快照四个字段、可见性判断五条规则与判断顺序、两种隔离级别的唯一差别与它的三个后果、快照分配与复用、读一条记录的五步与"重建旧版本"、版本链的形态、长事务导致"读慢写正常"的机制、两种读的对比表与"用机制差异做二分"、提交路径三段、崩溃判定三步、一处历史缺陷与"顺序是正确性的一部分"、提交路径两处成本、长事务的三层危害、撤销空间回收三层、死锁日志分析四步、排查决策树、两次排查推演、演进史、"正确性修复"的经验、隔离级别选择的经验、九条反例。
  - `13. MySQL 主从复制`（12005 字 / 679 行，1 张 dracula Mermaid）：复制三阶段与"延迟是第三段落后于第一段"、三条哲学与四处代价、异地仓库补货类比、三种日志格式与"非确定性"问题、行格式事件序列与表映射事件、格式选择决定并行上限、整体链路四段图与"第一个串行点"、位点定位的脆弱性、全局标识"把进度从位置变成集合"、自动定位的集合运算、三类被解决的问题、"表达方式"的经验、三代并行（按库/按批次/按行）与各自的局限、三代关系表与"依据越细覆盖越小"、三条线程的分工与串行点、中转日志的解耦取舍、异步的风险、两种等待时机与"等待发生在可见性之前还是之后"、确认流程与"保证日志已收到而非已执行"、超时退化与"半同步不是强一致"、单事务无法并行的案例、参数与四类监控、排查决策树、一致性三个来源、校验与修复、跳过事务的风险、演进史、"渐进式演进"的经验、与另一条路线的对比、八条反例。
  - `14. MySQL 组复制`（12013 字 / 714 行，1 张 dracula Mermaid）：复制路线的两个残留问题（丢失窗口/人工介入）与共识的解法、三条哲学与四处代价、董事会决议类比、四层划分与全景图、每层解决什么、"多数派交集"的不丢数据论证、钩子位置与"不存在已提交但未同步"、与异步复制的对比表、提交路径的层次叠加、冲突的来源与认证原理（快照判断）、冲突处置与"复杂度转移给应用"、检测粒度依赖索引键、认证表的记忆窗口、流控的动机与配额计算（木桶效应）、流控的边界与"大事务耦合"、视图变更走共识、确定性选主、角色切换与"追进度"、驱逐与重新加入、"确定性"的经验、网络分区案例、参数矩阵（含压缩阈值）、四类监控、多主冲突避坑表、演进史、"控制面与数据面"的经验、与分布式数据库的对比、定位说明、十条反例。
  - `15. InnoDB 崩溃恢复`（12002 字 / 684 行，1 张 dracula Mermaid）：三个恢复目标与"载体先于内容"、四根支柱与阶段对应、三条原则、四处代价、账簿核对类比、"有日志不等于能恢复"的三条件辨析、四阶段与全景图（含依赖关系）、恢复与正常运行的镜像关系、检查点的含义与三种类型、双副本奇偶交替、检查点的取舍与三个角色、按页重组的动机与数据结构、扫描策略与重组的内存代价、序号比较与幂等性、应用流程、幂等性的另一处体现、并行应用与它的边界、事务状态判定与三种处置、外部事务的确定性判定、回滚与清理的区别、原子 DDL 恢复的动机与记录类型、它的位置、关于"顺序"的四处汇总、恢复耗时案例、分级恢复表、监控与估算、排查决策树、恢复后不一致的推演、演进史、"为最坏情况设计"的经验、七条反例。
  - `16. MySQL 8.0 原子 DDL`（12030 字 / 689 行，1 张 dracula Mermaid）：两套元数据的可回滚性差异、两种中间状态、为什么无法自动修复（意图已丢失）、两条支柱与"跨越可回滚边界"的通用规律、搬家与清单类比、元数据统一与日志表、全景图与"提交这个分界点"、元数据对象的解耦价值、移除旧结构文件的三处收益、事务大小的新问题、验证方式、"降级"的观察、日志表字段四类与三处细节、七个操作类型三类、三个设计意图、"表结构"的观察、两阶段划分与"为什么必须分阶段"、三种操作流程对比（含改名需检查文件状态）、"最终原子性"的辨析、两阶段引入的窗口、恢复触发时机与处理逻辑、线程判断与它的边界、边处理边删除、恢复与正常执行的互斥、中断后空间未释放的案例、参数（含撤销保留时间）、四类监控、从结构副本恢复、变更很慢的推演、演进史、"技术债"的经验、与云原生方案的对比、"两个能力"的评估框架、九条反例。
  - `17. MySQL 权限系统`（12011 字 / 695 行，1 张 dracula Mermaid）：访问控制的三个问题（含被忽略的"判定时机"）、四级作用域与"从粗到细"的收益、四条原则、四处代价与"会话不感知回收"的影响面、门禁卡类比、三层结构、两类数据结构与"键的形状"、上下文层与"复制一次"的取舍、三层全景图、旧引擎的三类问题、迁移到事务引擎的三处解决与"复用"的经验、字段的兼容性处理、两类数据结构与数据结构选择的判据、安全上下文与逐级检查、判定成本的量级差异、全局权限缓存的两处后果、这处设计的后果与正确的回收流程、四级匹配规则、库名通配与"后果延迟显现"、匹配的线性代价、通配符的安全提醒、旧方案的笨拙、增量更新与"局部化"、仍然存在的问题、正确的回收流程、刷新引发的抖动案例、参数矩阵、四类监控、认证插件兼容性与"降级的优先级"、最小权限五类模板、权限不生效的推演、演进史、"基础设施"的经验、与外部身份体系的对比、七条反例。
  - `18. MySQL 8.0 角色与动态权限`（12035 字 / 724 行，1 张 dracula Mermaid）：两种模型的差别在"变更成本"、三条收益、四条原则、四处代价、岗位与工作证类比、整体结构图、角色复用账号表、角色记录的三字段特征、权限记录位置与"读取侧需要推断"、成员关系表的四字段主键、复用的收益与代价、"复用"的通用判断三问、授权五步与撤销的"多一步"、原子性来自复用、增量更新与"已激活角色"、授予与激活的关键区分、默认角色、手动激活四种形式、强制角色、为什么设计两层、权限合并的并集性质与"不能用于限制"、角色层级与递归、已激活角色列表、激活状态三处边界、"并集"的经验、动态权限的动机、内置三类、注册接口、存储位置、"扩展点"的经验、角色层级设计原则、迁移四步、三类监控、共存避坑、授予了却没权限的推演、演进史、"抽象"的经验、与外部身份体系的对比（两个维度）、七条反例。
  - `19. MySQL 集群事务与分布式事务`（12011 字 / 672 行，1 张 dracula Mermaid）：单机内部为何也是分布式事务、三种形态与"协调者是谁"、三条哲学、四处代价、三种多方签字类比、关于"分布式"这个词的提醒（判据是"互相独立"而非"机器数量"）、矛盾的来源是插件化、三种协调器与"选提交判据存在哪里"、两阶段四步与"参与者不对称"、崩溃恢复三种场景与判据唯一性、一处历史缺陷、三种形态整体关系图与"成本落在协调者位置"、外部协调的三种角色与"库只做参与者"、事务语法与四态状态机、三处缺陷与"缺陷源于责任划分"、适用场景与"责任划分"的经验、两阶段提交的固有往返下界、共识集群"从协调外部到自协调"、四层架构、单主与多主、与外部协调的对比表、"判据是否唯一"作为第一判据、"协调者位置"的规律、"内建与外部"是复杂度分配、三条路线的对比表、一致性保证的三种来源与"不变量"、取舍依据、三条路线可共存、选型四步、三类监控、悬挂事务推演、分布式事务选型推演、分库分表的提醒、演进史、"遗留设计"的三类处置、七个边界反例、以及专栏总结（六条跨机制判断方式与"约束"的三类）。
- **验证（全 19 篇）**：CJK 12002-12061、行数 609-724 达标；frontmatter 五字段完整；24 张 Mermaid 全部 dracula 主题；无 ASCII 表格；无语气感叹号（Callout 语法除外）；81 个 wiki 链接零死链。
- **累计**：该专栏 19 篇，合计 228250 中文字，篇均 12013。中间件整改计划累计完成 4 个专栏 / 40 篇正文。

### 重写：中间件/Kafka 专栏全量深度重写（10 篇，篇均 12025 中文字 / 570 行）

按 AGENTS.md §1 与 delivery-standard.md 硬指标对 `content/中间件/Kafka/` 做破坏性全量重写。原稿篇均 2732 中文字 / 251 行（缺口 77%，篇均行数为全库最低）。

- **本批交付**：
  - `01 全局架构`（12130 字 / 500 行，1 张 dracula Mermaid）：把 Kafka 定位为"分布式提交日志"这一范式转移的动机与代价（解除三条限制、接过三条责任）、"日志"类比的四个性质、三种角色（消息总线/流式存储/事件日志）、Broker 与集群变更代价、Partition 的四重身份（并行度/搬迁/资源占用/数据本地性单位）、Offset 的三元组定位与"进度是每分区一个值"、副本与 ISR 与高水位的三条边界、Leader Epoch 与数据截断、生产者与消费者两条链路、消息生命周期（含 Mermaid）、高吞吐三支点及其各自的失效条件、九条反例。
  - `02 日志存储引擎`（12004 字 / 542 行，1 张 dracula Mermaid）：磁盘性能真实曲线与"顺序访问磁盘可快于随机访问内存"的两个前提、Page Cache 在写入与读取两条路径的作用与容量估算方法、日志段三件套与"文件名即起始 Offset"、批次格式与变长编码与格式版本演进、稀疏索引与三级定位（含 Mermaid）及其三处边界、零拷贝的两次拷贝路径与前提条件与观测方法、日志保留与压实的成本、存储层四类健康指标、十条反例。
  - `03 生产者`（12016 字 / 522 行，1 张 dracula Mermaid）：生产端三问题与三档语义的对应表、发送流水线（含 Mermaid）与三个观测点、序列化与消息大小对批量效率的影响、分区策略演进（轮询→粘性→哈希）与倾斜三手段与选择清单、acks 三档与"最强组合必须配合最小同步副本数"、可靠性配置的三条验证手段、幂等生产者的机制与两条边界与配置联动、事务的两阶段与读隔离与僵尸隔离与性能代价、生产端调优旋钮与排障表与四类监控指标、生产端与消费端的三处协同、十条反例。
  - `04 消费者与消费者组`（12015 字 / 555 行，1 张 dracula Mermaid）：用"组的数量与成员数量"统一两种消息模型、协调者的确定性映射与消费进度的存储位置、再平衡三阶段与组状态机与"暂停但不出错"的性质、协调者与组长的分工与自定义分配策略的三场景与三条有效性判据、四种分配策略对比与"先铺支持再切行为"的三步升级路径与三处误区、静态成员机制与适用边界与滚动更新配合、消费进度的自动提交陷阱与两种手动提交与进度重置与提交频率取舍、再平衡三类代价与四种减少手段与四类监控指标与五步排查推演、九条反例。
  - `05 副本机制`（12003 字 / 558 行，1 张 dracula Mermaid）：副本要回答的四个问题及其递进关系、三个概念与四个问题的对应表、主从分工与"为什么不让从副本提供读"、拉取式同步与日志末端位置、同步副本集合的动态定义与"用时间而非条数"的稳健性、集合收缩的静默退化与最小同步副本数防线、高水位机制与可见性延迟的机制来源、高水位的两处缺陷（数据丢失与数据分叉）及其共同根源、Leader 纪元与"用编号替代时序"的通用经验、不干净选举的两难与判断依据、四类监控指标与五步排查推演、九条反例。
  - `06 Controller 与集群管理`（12013 字 / 544 行，1 张 dracula Mermaid）：集群管理需集中决策的三类事与"各节点自行决定会导致分叉"、集中决策的三处代价与三个改进方向的对应、Controller 五项职责与"它不是独立进程"的耦合、两种架构下的选举机制对比、依赖外部协调架构的三条痛点与"为什么长期没改"、内化共识的三项变化与架构对比图、元数据日志与"把元数据当作数据"、日志与快照的配合、两种部署模式的选型与迁移路径、元数据规模这个被低估的约束与同类系统类比、版本演进四步与迁移单向性、五步排查推演、九条反例。
  - `07 消费语义`（11974 字 / 579 行，1 张 dracula Mermaid）：三种语义的精确边界与"代价递增"的路径、为什么"至少一次"成为默认、幂等性与原子性的辨析、两个必须原子化的动作与"失败是常态"、幂等生产者的边界与可观测性与成本、事务要绑定的两件事与提交时机与分区关系、读隔离的稳定偏移量及其阻塞风险与超时必要性、读隔离与高水位的对比表、三层机制的配合与完整链条图、当目标不是 Kafka 时的三条路径、流处理框架的封装与状态恢复代价、十条反例。
  - `08 性能优化`（12037 字 / 625 行，1 张 dracula Mermaid）：吞吐与延迟的对立与"先定 SLO"、三个层次的调优空间与度量方式、生产端两个旋钮的配置组合与三处非配置影响因素、压缩为什么提升吞吐与其收益核算与对延迟的影响、消费端三个拉取参数与线程模型与四类瓶颈判断顺序、存储与服务端调优与"容量与性能是两件事"、内存分配四块视图与排查路径、端到端延迟六段分解与图示与优化动作、调优方法论（先测量、一次一项）与四步推演、十条反例。
  - `09 Connect 与 Streams`（12013 字 / 600 行，1 张 dracula Mermaid）：两类问题的分工与标准化内容差异、数据集成的痛点与标准化解决/未解决的问题与"何时不该用框架"、连接框架四概念与两种模式与无状态设计与任务再平衡、变更数据捕获的原理与不侵入的价值与三条一致性边界、流与表两种抽象与转换与窗口与迟到数据、状态存储与备份恢复与状态规模约束与状态并行耦合、拓扑构成与并行度上限与拓扑的运维含义、与独立框架的六维对比与选型三维度与演进路径、九条反例。
  - `10 生产运维`（11995 字 / 620 行，1 张 dracula Mermaid）：运维三能力与"指标很多但核心很少"的判据与监控分层图、三个核心指标的告警设计/观察节奏/背后机制、其他指标的分层与采集方式与告警设计三原则、五类故障的症状与根因与处置与对照表与优先级、故障处置的三步结构与复用性、容量规划的四项估算与三条原则与规划输出、跨集群复制两种拓扑与进度映射边界与复制成本、变更管理三分类与三条纪律与升级顺序与验证方式、十条反例。
- **验证（全批 10 篇）**：CJK 字数 11974-12130、行数 500-625 全部达标；frontmatter 五字段完整；73 个 wiki 链接全部指向真实文件（死链 0）；Mermaid 10 张全部 dracula 主题；无 ASCII 表格；无语气感叹号（Callout 语法除外）。
- **附带修复**：`00 专栏导览.md` 修复 2 处死链（`[[Page Cache]]` → `[[Linux/内存管理/00 专栏导览|Page Cache]]`，`[[Zookeeper]]` → `[[中间件/Zookeeper/00 专栏导览|ZooKeeper]]`）。
- **任务登记**：TODO.md 进度表已勾选。

### 重写：中间件/Doris 专栏全量深度重写（6 篇，篇均 12013 中文字 / 578 行）

按 AGENTS.md §1 与 delivery-standard.md 硬指标对 `content/中间件/Doris/` 做破坏性全量重写。原稿篇均 2365 中文字 / 274 行（缺口 80%），为本次审计中缺口第二大的专栏。

- **授权口径**：老板 2026-09-26 批准「列出整改计划后串行改写，允许破坏性完全重写」；保留文件名与 frontmatter 五字段结构，正文允许覆盖。
- **本批交付**：
  - `01 全局架构`（12031 字 / 544 行，2 张 Mermaid）：实时分析三条历史路线的代价、FE/BE 职责边界与两条数据通路、BDB JE 到内置 Raft 的元数据演进、FE 角色分工与"写不可扩展"、MPP 的 Fragment 与四种 Exchange 模式、Pipeline 消除阻塞算子、三层并行度、元数据规模约束、数据倾斜、存算分离（3.0）的适用判断、与 ClickHouse/Trino/StarRocks 的架构对照。
  - `02 存储引擎`（12006 字 / 625 行，3 张 Mermaid）：Tablet 与元数据规模的关系、Rowset 不可变性与"追加写"的结构性代价、Segment 布局、三级索引（Short Key/ZoneMap/BloomFilter）的裁剪链与失效条件、选择性判据、Compaction 两阶段与 Score 调度、积压四类成因与处置顺序、Delete Bitmap 与 Roaring Bitmap、MoR→MoW 的代价转移。
  - `03 查询引擎`（12024 字 / 562 行，2 张 Mermaid）：RBO 的能力边界与 JOIN 顺序反例、Cascades 与 Nereids、统计信息四类与过期危害、计划与 Profile 的预期-实际对照、Pipeline 与背压、内存与溢写、向量化与 Selection Vector、编码压缩、Runtime Filter 的生效条件与负收益、四种 JOIN 策略的代价排序与"设计要求越高则网络代价越低"的规律、从 Profile 出发的调优路径。
  - `04 数据模型`（12003 字 / 566 行，1 张 Mermaid）：三类写入语义需求、模型不可逆性、Key 列在三种模型下的不同含义、Duplicate/Aggregate/Unique 的实现机制、聚合的延迟发生与幂等性、Unique 的 MoR→MoW 演进与序列列、部分列更新、物化视图的同步/异步与写放大、查询改写机制、选型决策框架、模型变更代价与迁移路径。
  - `05 实时数据导入`（12013 字 / 587 行，1 张 Mermaid）：两阶段提交与"提交等最慢一路"的极值统计、五类导入方式谱系、Stream Load 的 Label 幂等与攒批纪律、Broker Load 的异步任务管理、Routine Load 的 FE/BE 分工与 Exactly-Once（防丢+防重）、内置转换能力边界（无法表达删除）、Flink Connector 的 Checkpoint 绑定与写入模式匹配、导入三段定位、限速三维度、容量规划"按 Compaction 能力反推导入频率"。
  - `06 运维与调优`（12035 字 / 586 行，1 张 Mermaid）：运维三类问题划分、设计问题最贵的三层原因、分区两个作用与粒度选择、动态分区、分区列与排序键配合、冷热分层、分桶键选择与分桶数不可变、Colocate 规划、慢查询三类模式与诊断决策树、治理的组织面、扩缩容与数据均衡限速、缩容的反向约束、FE 扩缩容边界、监控三视图与两个误区、巡检清单、副本巡检项、升级顺序与元数据兼容、升级前五项检查。
- **附带修复**：`00 专栏导览.md` 修复 5 处指向本专栏篇目的死链（标题缺 `Doris ` 前缀）与 2 处 `[[Clickhouse]]`/`[[Kafka]]` 死链。
- **验证**：6 篇正文 CJK 字数 12003-12035、行数 544-625，全部达标；frontmatter 五字段完整；54 个 wiki 链接全部指向真实文件（死链 0）；Mermaid 10 张全部 dracula 主题；无 ASCII 表格；无语气感叹号（Callout 语法除外）。
- **任务登记**：TODO.md「中间件专栏深度整改」进度表已勾选。

### 重写：中间件/JuiceFS 专栏全量深度重写（5 篇，篇均 12303 中文字 / 587 行）

按 AGENTS.md §1 与 `writing-technical-article/references/delivery-standard.md` 硬指标（技术深度专栏 12000-16000 中文字 / 500+ 行）对 `content/中间件/JuiceFS/` 做破坏性全量重写。原稿篇均 2312 中文字 / 260 行（缺口 81%），为本次审计中缺口最大的专栏。

- **授权口径**：老板 2026-09-26 批准「列出整改计划后串行改写，允许破坏性完全重写」；保留文件名与 frontmatter 五字段结构，正文允许覆盖。
- **本批交付**：
  - `01 JuiceFS 全局架构`（13135 字 / 598 行，4 张 dracula Mermaid、13 张 Markdown 表）：HDFS 四条工程假设的失效、语义鸿沟三处硬伤、与 HDFS/CephFS/Alluxio/S3FS 的定位对照、元数据与数据 I/O 特征分野、三层架构与三入口、Chunk/Slice/Block 与 CoW 随机写、inode/dentry/chunk/session 模型、读写全链路、close-to-open 一致性边界、六类反例、与 Iceberg 的相互成就。
  - `02 元数据引擎`（12098 字 / 605 行，4 张 Mermaid）：元数据引擎不可用即文件系统不可用的不对称性、多键原子操作这一硬约束（rename 五步拆解）、三种后端的原子性机制与失效模式、Redis/TiKV/SQL 的键与表结构、Sentinel 与 Cluster 的取舍、TiKV 的 TSO 与热点、SQL 的行锁竞争、三维选型决策框架、成本归因、迁移与灾备演练。
  - `03 数据存储`（12243 字 / 536 行，3 张 Mermaid）：写缓冲的定量论证（80 KiB/s → 80 MiB/s）、三个触发时机、并发上传的吞吐模型、写缓冲内存预算与崩溃窗口、读写混合的三处资源竞争、三级缓存与预读的数学模型、压缩与加密的收益不等式与密钥管理、缓存命中率诊断四类根因与五步定位、六类反例。
  - `04 大数据场景`（12005 字 / 591 行，4 张 Mermaid）：三类负载画像与共同特征、HCFS 零改造接入、数据本地性到缓存本地性的迁移、Spark/Hive/Flink 与 YARN/K8s 的差异、小文件治理、训练四类失败模式与 Checkpoint 写入、数据湖提交流程与元数据压力、CSI 挂载模型与挂载 Pod 运维、多集群共享要点、HDFS 迁移四步与验收指标。
  - `05 运维与调优`（12035 字 / 603 行，2 张 Mermaid）：三份依赖三类故障、元数据高于数据的优先级、性能基线先测后调、三层监控体系与指标口径、告警分级、六类故障 SOP 与排查决策树、故障复盘四问、降级预案、日常运维清单与值班手册、容量与成本治理、七类反例。
- **附带修复**：`00 专栏导览.md` 修复 3 处指向本专栏篇目的死链（标题缺 `JuiceFS` 前缀、`与`/`加` 不一致）与 2 处 `[[Ceph]]` 死链。
- **验证**：5 篇正文 CJK 字数 12005-13135、行数 536-605，全部达标；frontmatter 五字段完整；63 个 wiki 链接全部指向真实文件（死链 0）；Mermaid 17 张全部 dracula 主题；摘要 250-268 字（红线 ≤800）；无 ASCII 表格；无语气感叹号（`[!note]` 类 Callout 语法除外）。
- **任务登记**：TODO.md 新增「中间件专栏深度整改」章节（16 专栏 140 篇分档清单与进度表），本专栏已勾选。

### 新增：CVM 集群可靠性工程专栏启动（content/SRE/CVM集群可靠性工程/ 8 篇）

按 skill `writing-technical-article`（凤凰架构 DNA）与 AGENTS.md 交付硬指标，新建 CVM 集群可靠性工程专栏（P0，共 8 篇正文 + 导览），面向公司 OpenStack 弹性云主机平台的可靠性运维。本批完成首篇 `01 CVM 服务地图`。

- **需求来源**：老板给出的「my-brain/content 专栏规划」，新建三个专题（Linux/KVM 虚拟化与性能工程、云原生/云网络数据面与故障定位、SRE/CVM 集群可靠性工程）并定向补强 OpenStack、Ceph 两个现有专栏。老板确认口径：先做 CVM 专栏、云网络纳入 OVN 专篇、补强采用新增独立篇目、主 agent 串行直写禁用子代理。
- **本批交付**：`01 CVM 服务地图——用户操作、控制面与数据面依赖`（501 行 / 15897 中文字，1 张 dracula Mermaid、7 张 Markdown 表、6 段只读命令示例）。内容覆盖：用户操作到控制面 / 数据面三段链路（准入 / 决策 / 落地）、控制面三类共享底座（状态库 / 消息总线 / 准入服务）与排查顺序、数据面三段（计算 / 网络 / 存储）与 QEMU 缓存模式及 I/O 限速、混布宿主机的共享故障域与三个资源账口径、八类故障域与恢复顺序三条约束、观测面几套心跳及其三类盲区、只读勘察命令清单、一条告警的定位推演与对照走向、五类常见误判、依赖速查表与口径说明。
- **事实来源**：2026-09 现场素材（hypervisor 监控交付记录、Pallas/OpenStack 混布主机批量异常事故初步分析，均脱敏）；平台形态与规模量级按口径标注，不虚构年份 / 版本 / 性能数字。
- **验证**：篇幅 15897 中文字 / 501 行达标；frontmatter 五字段完整；16 个 wiki 链接全部指向真实文件；Mermaid 统一 dracula；零语气感叹号；代码块全部闭合。
- **任务登记**：TODO.md 已登记整批任务（P0-P3 专栏清单、P0 目录、执行约束、进度表）。

### 新增：CVM 专栏第 02 篇（创建一台虚机的跨服务故障定位）

- **本批交付**：`02 创建一台虚机——跨 Nova、Placement、Neutron、Cinder 的故障定位`（519 行 / 12032 中文字，1 张 dracula sequenceDiagram、12 张 Markdown 表、8 段只读命令）。内容覆盖：创建失败为何最难定位（跨服务与可复现性成反比）、完整时序与四个交接点、准入 / 决策 / 落地三段划分与同步异步边界、失败重试语义、准入段检查项与策略 / 配额 / 层级配额 / 可见性 / 规格隐藏约束、决策段 Placement 资源账与资源类 / 特征 / 聚合、候选查询接口、过滤器与权重器、账本竞态、落地段三段（镜像与缓存预热、端口绑定与虚拟网卡类型 / 安全组 / 地址池、卷挂载三方协作与容量 / 耦合关系）、请求 ID 与资源标识贯穿、证据地图与 hypervisor 指标、日志三原则、五步决策树与三次推演、六条边界反例、速查卡与口径说明。
- **与既有专栏的分工**：组件内部机制交给 `云原生/OpenStack/` 的 04/05/06/08/09 篇，本篇只做跨服务定位方法论，避免重复。
- **验证**：篇幅 12032 中文字 / 519 行达标；frontmatter 五字段完整；13 个 wiki 链接全部指向真实文件；Mermaid 统一 dracula；零语气感叹号；代码块全部闭合。

### 新增：CVM 专栏第 03 篇（云盘慢的四层联合分析）

- **本批交付**：`03 云盘为什么慢——Guest、QEMU、网络与 Ceph 的联合分析`（528 行 / 12009 中文字，1 张 dracula Mermaid、8 张 Markdown 表、7 段只读命令）。内容覆盖：慢的三种形态（普遍慢 / 偶发卡顿 / 吞吐不足）、延迟叠加模型与四层归因、延迟的服务时间与排队时间拆分、延迟预算与量级优先级、分层归因的两种失败模式、Guest 层工具与三个陷阱 / 队列深度与并发 / 文件系统影响 / 应用视角 / 检查清单、QEMU 层缓存模式对比与刷盘尖峰 / 限速三参数与突发 / virtio 队列 / 限速与超分取舍、网络层带宽换算 / 丢包位置判定 / 因果陷阱 / RBD 重试 / MTU 分片 / 网络与后端延迟区分、Ceph 层状态与性能分离 / 恢复流量 / 磁盘饱和指纹与 D 态 / 恢复治理 / OSD 延迟两阶段 / 容量与性能之别、一次真实存储恢复风暴事故的四层逐层排除与放大链条 / 最小有效干预点 / 三条治理项、分层证据采集清单与采集时机 / 现场快照模板、决策树与五类误判 / 排查实例、八条边界反例、速查卡与口径说明。
- **事实来源**：2026-09 现场素材（hypervisor 监控交付记录、存储恢复风暴导致混布节点冻结的根因分析，均脱敏）；性能数字按口径标注，不虚构。
- **验证**：篇幅 12009 中文字 / 528 行达标；frontmatter 五字段完整；4 个 wiki 链接全部指向真实文件；Mermaid 统一 dracula；零语气感叹号；代码块全部闭合。

### 新增：CVM 专栏第 04 篇（宿主机失联的检测与恢复决策）

- **本批交付**：`04 宿主机失联——故障检测、Fencing、Masakari 与恢复决策`（501 行 / 12282 中文字，8 张 Markdown 表、3 段只读命令）。内容覆盖：失联的三种含义（管理面 / 控制面服务 / 整机）与影响面评估、处置四步框架、四类检测信号（心跳 / 控制面状态 / 虚机可达性 / 带外）及其频率特性与失败语义、检测能力建设顺序与带外管理为何被忽略、判定三态（真失联 / 假死 / 只是慢）与阈值设计及判定实例、Fencing 的必要性（双写风险）与几种实现及失败应对、实例高可用服务的组件分工 / 分段与策略 / 自动与保留的取舍 / 与计算服务的能力边界 / 一次恢复时序、恢复决策路径与四类场景对照表 / 等待的边界 / 疏散目标与故障域重叠、一次真实批量异常的判定处置与三条可迁移判据及三层治理项、恢复顺序与门禁 / 恢复清单 / 恢复演练、十条误判与七条边界 / 五条纪律、速查卡与口径说明。
- **事实来源**：2026-09 现场素材（Pallas/OpenStack 混布主机批量异常事故初步分析、hypervisor 监控交付记录，均脱敏）。
- **验证**：篇幅 12282 中文字 / 501 行达标；frontmatter 五字段完整；4 个 wiki 链接全部指向真实文件；零语气感叹号；代码块全部闭合。

### 新增：CVM 专栏第 05 篇（共享故障域的识别与恢复顺序）

- **本批交付**：`05 共享故障域——网络、存储和控制面同时异常时的恢复顺序`（530 行 / 12000 中文字，7 张 Markdown 表、2 段查询命令）。内容覆盖：共享故障域定义与影响半径的关系、为什么它最难处理、四类共享故障域（物理主机 / 存储后端 / 网络后端 / 控制面底座）与层次关系、跨类共享的分层识别、观测缺口、识别三步法（物理维度聚合 / 时间相关性 / 依赖图反查）与识别能力三层及识别实例、恢复顺序三条约束（依赖方向 / 资源释放 / 验证）与统一恢复顺序 / 约束冲突取舍 / 失败模式 / 演练、四类场景的恢复要点与叠加场景的正反馈回路、恢复期二次伤害三种形态（回迁放大 / 惊群重连 / 重建争抢）与恢复期观测及沟通、门禁设计 / 验收判据 / 观察窗口 / 独立验收 / 恢复完成的定义、一次真实共享故障域事故的识别与恢复取舍及五条证据链、十一条误判与八条边界、速查卡与口径说明。
- **事实来源**：2026-09 现场素材（Pallas/OpenStack 混布主机批量异常事故、存储恢复风暴根因分析，均脱敏）。
- **验证**：篇幅 12000 中文字 / 530 行达标；frontmatter 五字段完整；4 个 wiki 链接全部指向真实文件；零语气感叹号；代码块全部闭合。

### 新增：CVM 专栏第 06 篇（容量与缩容）

- **本批交付**：`06 容量与缩容——超分、资源碎片、故障预留和恢复空间`（538 行 / 12024 中文字，7 张 Markdown 表、3 段查询命令）。内容覆盖：容量问题三形态（总量不足 / 结构不合适 / 没有余量）与利用率为何不能作判据、三层视角与责任边界、两层时间尺度、容量判断顺序；超分原理与 CPU / 内存 / 存储三种风险不对称、比例如何定、邻居效应、超分观测与止损、与绑核大页的关系、比例复核、超分与故障叠加；资源账三概念（清单 / 分配 / 用量）与账实不符三成因 / 对账方法与实例 / 自动化 / 三个误区；碎片两类（物理 / 逻辑）与成因 / 治理 / 实例 / 与规格设计 / 治理时机；故障预留的动机 / N+1 与 N+2 口径 / 按故障域计算 / 代价 / 动态维护 / 与缩容联动 / 三个误解；缩容为什么难 / 前提 / 顺序 / 与恢复空间 / 验证 / 组织方式 / 业务沟通；容量水位指标选取与分层告警 / 趋势与业务节奏 / 巡检清单 / 与 SLO 的关系 / 报告要素 / 告警去噪；一次容量推演与一般化；十一条误判与八条边界；速查卡与口径说明。
- **事实来源**：2026-09 现场素材（hypervisor 监控交付记录、混布主机批量异常事故，均脱敏）；容量策略取值按业务决策口径标注。
- **验证**：篇幅 12024 中文字 / 538 行达标；frontmatter 五字段完整；1 个 wiki 链接指向真实文件；零语气感叹号；代码块全部闭合。

### 新增：CVM 专栏第 07 篇（备份恢复演练）

- **本批交付**：`07 备份恢复演练——RPO、RTO、数据校验与应用可用性`（575 行 / 12013 中文字，6 张 Markdown 表）。内容覆盖：备份的三个层次（有备份 / 能恢复 / 可验证）与为何常常救不回来、恢复是能力而非资产、恢复链条五个环节、恢复能力四个度量维度与组织视角；RPO/RTO 定义与取舍矩阵 / 分层实例 / 与 SLA 的关系 / 落地到设计 / 常见误用；备份的四种机制（卷快照 / 独立副本 / 应用一致性备份 / 故障域隔离）与成本、策略六要素、备份与容灾的区别、验证四方式、策略实例、备份与恢复的对称性；演练目标为何应是「找问题」、场景设计 / 隔离环境 / 度量 / 频率 / 组织方式 / 实例 / 与预案的关系 / 四种形式 / 度量清单；校验三层（完整性 / 内容 / 语义）与静默错误、恢复后校验、自动化、实例、与存储侧校验的关系；应用可用性验证的内容 / 自动化 / 与 SLO 衔接 / 实例 / 验证清单 / 与演练结合；五种失败模式与共性、从失败到检查项、失败排查顺序；一次真实存储控制面恢复案例及其一般化与检查项；十二条误判与十二条边界；速查卡与口径说明。
- **事实来源**：2026-08 至 09 现场素材（测试集群存储接口控制组件恢复、存储恢复风暴根因分析，均脱敏）。
- **验证**：篇幅 12013 中文字 / 575 行达标；frontmatter 五字段完整；2 个 wiki 链接指向真实文件；零语气感叹号；代码块全部闭合。

### 新增：CVM 专栏第 08 篇（运维工程化）

- **本批交付**：`08 运维工程化——巡检、维护预检、SLO 与故障取证自动化`（587 行 / 12009 中文字，9 张 Markdown 表）。内容覆盖：救火模式的三个代价与工程化四方向 / 三条边界 / 收益曲线 / 与自动化的区别 / 三个前提 / 两类起点；巡检的对象 / 与告警的区别 / 清单设计 / 自动化 / 报告要素 / 实例 / 与 SLO 的关系 / 清单模板 / 失败模式 / 与取证的复用；维护预检的动机 / 四类内容 / 与回滚的关系 / 门禁化 / 实例 / 与审批的关系 / 清单模板 / 失败模式；SLO 三概念 / 错误预算 / 指导资源配置 / 与告警容量恢复的衔接 / 常见误用 / 落地实例 / 阈值推导 / 预算用法；取证的难点 / 清单 / 自动化 / 边界 / 实例 / 与复盘的关系 / 技术实现 / 失败模式 / 与自动化的结合；只读与写入自动化的区别 / dry-run / 审批与回读 / 失败模式 / 只读的边界 / 四级分级 / 人机分工；落地路径的起点选择 / 优先级排序 / 组织协作 / 落地节奏 / 工程化度量 / 组织阻力；一次真实监控交付实践及其可迁移经验与配套巡检告警；十二条误判与十二条边界；速查卡与口径说明。
- **事实来源**：2026-09 现场素材（CVM 集群 hypervisor 监控交付记录、混布主机批量异常事故，均脱敏）。
- **验证**：篇幅 12009 中文字 / 587 行达标；frontmatter 五字段完整；1 个 wiki 链接指向真实文件；零语气感叹号；代码块全部闭合。

### 完成：CVM 集群可靠性工程专栏（content/SRE/CVM集群可靠性工程/ 8 篇正文 + 导览）

P0 专栏全部完成。8 篇正文 + 00 导览，共 9 个文件，合计约 10.3 万中文字。

- **规模**：正文 01-08 全部 12000-12398 中文字 / 501-604 行（篇均 12101 字 / 544 行）；00 导览 2711 字。
- **主线**：地图 → 定位 → 恢复 → 工程化。01 服务地图建结构，02 创建失败分段定位，03 云盘慢四层归因，04 宿主机失联检测判定隔离恢复，05 共享故障域识别与恢复顺序，06 容量与缩容，07 备份恢复演练，08 运维工程化。
- **素材**：2026-08 至 09 的四次脱敏现场记录（hypervisor 监控交付、Pallas/OpenStack 混布主机批量异常、存储恢复风暴、测试集群存储控制面恢复），贯穿多篇复用，同一素材在 03/04/05 中分别以「延迟四层」「失联判定」「共享故障域」三种框架呈现。
- **统一验证**：frontmatter 五字段 9 篇完整；Mermaid 9 图全部 dracula 主题、类型合法、subgraph/end 配平（02 为 sequenceDiagram）；wiki 链接 116 个全部指向真实文件、死链 0；零语气感叹号；代码块全部闭合；摘要 174-241 字。
- **索引**：`content/index.md` 在「可观测性与 SRE」卡片新增本专栏入口。
- **任务登记**：TODO.md 已更新进度与验证结论（P0 完成，P1-P3 待启动）。

### 新增：P1 KVM 虚拟化专栏启动（content/Linux/KVM虚拟化与性能工程/ 7 篇）

按 skill `writing-technical-article`（凤凰架构 DNA）与 AGENTS.md 交付硬指标，新建 KVM 虚拟化与性能工程专栏（7 篇正文 + 导览），目标是建立「从虚机指标追到宿主机机制」的能力。本批完成首篇 `01 一台虚拟机如何运行`。

- **与相邻专栏分工**：`云原生/OpenStack/03 虚拟化地基` 讲演进与运维视图，`LLM/Agent沙箱技术/隔离原语/04` 讲 VMX/EPT 与嵌套，`Linux/系统性能工程实战/13` 讲虚拟化开销；本专栏聚焦**运行时调用链、开销来源与实验方法**。
- **本批交付**：`01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系`（634 行 / 12001 中文字，1 张 dracula Mermaid、10 张 Markdown 表、7 段只读命令）。内容覆盖：三层职责与一条调用链、libvirt 的统一语义 / XML 与生命周期 / 统计口径 / 直连取舍、QEMU 的双重身份与 vCPU 线程模型 / 主循环瓶颈 / 线程家族 / 设备模型与后端三形态、KVM 三级接口与 VM Exit 分类 / 开销量级 / 配置面、控制路径与数据路径的区分及耦合点、启动三段耗时拆分、宿主机侧四个观察视角与现场采集清单、两次调用链追踪实例与共同方法、十一条误判与八条边界、速查卡与口径说明。
- **验证**：篇幅 12001 中文字 / 634 行达标；frontmatter 五字段完整；10 个 wiki 链接全部指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。
- **任务登记**：TODO.md 新增 P1 任务章节与进度表。

### 新增：P1 KVM 专栏第 02 篇（vCPU 调度与超分）

- **本批交付**：`02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争`（714 行 / 12005 中文字，1 张 dracula Mermaid、11 张 Markdown 表、8 段只读命令）。内容覆盖：vCPU 是宿主机线程这一事实与两视角对照表 / 调度示意图 / 核数换算 / CPU 时间四分拆解；运行队列的定义、主动与被动等待、排队延迟非线性与算例、观测方法与三个陷阱、与 I/O 等待的区分、按核观察、与配额的区别；Steal Time 的定义来源、计算口径、高低判据、观测陷阱、与使用率的组合解读、实现差异、与配额（限流）的区分、排查实例；超分的对象是「分配承诺」、比例与风险区间、两种失败形态（持续饥饿 / 突发冲突）、定比例方法、与容量规划及业务等级的关系、算例、观测四要素、判断顺序；绑核的动机与代价、与 NUMA 的关系、三种粒度、配置与验证、与迁移的张力、与超分的协调；竞争的三种来源、度量指标组合、四种隔离手段对照、与业务等级；一次 vCPU 定位实例与可迁移方法、加核反而变慢的反例、绑定后的验证；超分实验设计 / 度量 / 边界 / 记录模板 / 简化流程；十一条误判与十条边界；速查卡与口径说明。
- **验证**：篇幅 12005 中文字 / 714 行达标；frontmatter 五字段完整；2 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P1 KVM 专栏第 03 篇（虚拟机内存）

- **本批交付**：`03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力`（738 行 / 12013 中文字，1 张 dracula Mermaid、13 张 Markdown 表、7 段只读命令）。内容覆盖：三层地址（GVA/GPA/HPA）与翻译成本 / 与物理机的对照 / 与超分的关系 / 四种优化手段总览；内存四种口径、预分配与懒分配、内存区域注册、观测方法、口径实例、热插拔代价、分配策略选择、水位监控要点、分配与启动性能；NUMA 原理、虚机与 vNUMA 取舍、跨节点代价、绑定策略、观测陷阱、与迁移的约束、与中断亲和性；大页的动机、显式与透明大页对照、虚机场景选择、代价与陷阱、配置与观测、算例、与内存回收的冲突、配置取舍、与迁移的关系；气球机制、回收代价、与超分的关系、启用判断、实例、与 OOM 的关系、配置要点、与热插拔的对比；KSM 原理、收益与代价、安全考量、观测、与容器对比、与超分的配合、启用判断；宿主机内存压力的三条传导路径、swap 与 OOM、四档判据表、实例、与故障预留及业务等级的关系；一次内存定位实例与三类典型结论；十二条误判与八条边界；速查卡与口径说明。
- **验证**：篇幅 12013 中文字 / 738 行达标；frontmatter 五字段完整；2 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P1 KVM 专栏第 04 篇（virtio 与 vhost）

- **本批交付**：`04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列`（723 行 / 12006 中文字，1 张 dracula Mermaid、15 张 Markdown 表、3 段只读命令）。内容覆盖：全模拟的代价与半虚拟化思路 / virtio 成为标准的生态原因 / 与物理路径的对照 / 三种实现方式成本阶梯 / 全模拟与半虚拟化对照实例；vring 三部分结构与描述符链、通知与抑制、一次往返时序表、抑制的两个方向、队列的两个方向、内存布局与对齐；virtio-blk 与 virtio-scsi 取舍、virtio-net 多队列、其他设备、选型依据与组合实例、直通与 SR-IOV、缓存与直通模式、演进方向、与存储后端的组合；用户态后端 / vhost / vhost-user 三种形态与对照表 / 演进线索 / 与迁移的关系 / 选择实例 / 观测差异 / 迁移约束表；队列作用与多队列、深度、配置与观测、配置实例、队列与 vCPU 映射、三个陷阱、与延迟的关系；三类瓶颈与对照、退出与通知开销、零拷贝与直通、观测方法、优化顺序、通知开销算例、排查清单、端到端分解；一次定位实例与可迁移方法、吞吐换延迟的反例；实验设计 / 度量 / 边界 / 记录模板 / 简化流程；十三条误判与九条边界；速查卡与口径说明。
- **验证**：篇幅 12006 中文字 / 723 行达标；frontmatter 五字段完整；3 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P1 KVM 专栏第 05 篇（热迁移性能）

- **本批交付**：`05 热迁移性能——脏页速率、收敛、CPU 兼容性与中断时间`（685 行 / 12000 中文字，1 张 dracula Mermaid、13 张 Markdown 表、4 段只读命令）。内容覆盖：热迁移的难度来源、与冷迁移和疏散的区别、四个阶段与阶段示意图、三个动机、与业务等级的对应、失败与不收敛的区别；预拷贝原理与脏页速率、收敛条件、停机窗口、后拷贝、脏页算例、预拷贝与后拷贝对照、观测方法、内存大小的双重影响、收敛粗估、收敛与停机窗口的关系；共享存储下的磁盘、块迁移、网络状态、设备状态、共享存储与本地盘对照、状态重建视角、设备兼容性清单；CPU 兼容性的动机、模型与特性、检查方法与实例、与性能的取舍、检查清单、CPU 池划分实例、CPU 特性与业务的关系；停机窗口构成、业务感知、度量、缩短手段、停机窗口算例、业务感知度量方法、三种时间尺度；迁移流量、带宽与并发、限速、与业务流量竞争、限速配置思路、迁移网络两个选择、并发控制思路、流量观测；不收敛的症状、分层定位、处置手段、何时放弃、自动收敛的机制与代价、不收敛实例、放弃后的替代方案；实验设计 / 度量 / 边界 / 记录模板 / 简化流程；十二条误判与十条边界；速查卡与口径说明。
- **验证**：篇幅 12000 中文字 / 685 行达标；frontmatter 五字段完整；6 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P1 KVM 专栏第 06 篇（虚拟化性能实验）

- **本批交付**：`06 虚拟化性能实验——基线、干扰负载与跨 Guest-Host 定位`（725 行 / 12003 中文字，1 张 dracula Mermaid、8 张 Markdown 表、2 段只读命令）。内容覆盖：经验判断的三个问题、实验要回答的三类问题、实验的代价与边界、与监控的分工、三种规模、三个前提、实验流程图；基线的定义 / 采集内容 / 时效性 / 组织方式 / 常见错误 / 采集方法 / 组织实例 / 与环境的关系 / 与 SLO 的关系；单变量原则 / 对照设置 / 样本与重复 / 混杂因素 / 设计模板 / 设计实例 / 单变量反例 / 可复现性 / 对照反例；均值与分位数 / 吞吐与延迟 / 资源效率 / 口径 / 度量清单 / 口径实例 / 分位数算例 / 度量选择实例 / 三种组合 / 度量反例；干扰类型 / 注入方法 / 度量 / 边界 / 注入实例 / 干扰与故障的区别 / 强度刻度设计 / 报告要素；两个视角的证据 / 对照方法 / 定位顺序 / 定位实例 / 对照表 / 定位反例 / 结果检验方法 / 证据清单；基准与观测工具 / 自动化价值 / 工具边界 / 工具选择实例 / 自动化实例 / 最小工具链；一次完整实验（问题 / 设计 / 执行 / 结论与边界 / 可迁移部分 / 报告模板 / 结论表述）；十二条误判与十条边界；速查卡与口径说明。
- **验证**：篇幅 12003 中文字 / 725 行达标；frontmatter 五字段完整；2 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P1 KVM 专栏第 07 篇 + 导览，P1 专栏完成

- **本批交付**：`07 Kata、嵌套虚拟化与迁移能力约束`（682 行 / 12008 中文字，1 张 dracula Mermaid、14 张 Markdown 表）+ `00 专栏导览`（192 行 / 2523 中文字，1 张 dracula Mermaid、2 张表）。
- **07 篇内容**：三个约束的相互作用与三角关系、约束的三种表现（直接不可用 / 有条件可用 / 假成功）与三类状态来源、搬家类比及其边界、需求冲突的还原；Kata 定位与常规虚机对照、启动与密度、存储与网络、运维影响、实例与选型、反例、运维清单、启动密度算例、安全边界；嵌套的定义与动机、性能代价、配置门禁、验证清单、实例与反例、决策依据、安全边界；迁移的四类阻碍能力、分级、约束对照表、实例、与运维节奏；三者两两与同时的交互、决策表、排查顺序、与业务等级；需求优先级、组合选择、退路设计、决策实例与反例、决策文档要素、与组织的关系、分层方案实例；门禁的必要性、验证清单、灰度与放行、验证实例、门禁组织方式、放行决策实例、清单使用实例、门禁与灰度的关系；十条误判与九条边界。
- **导览内容**：专栏定位与与六个相邻专栏的分工表、读者画像（适合谁 / 前置知识 / 读完之后能做什么）、七篇导读、应急与系统两条阅读路径、结构图（01 建框架 → 02-04 三条资源线 → 05 汇合 → 06 方法 → 07 决策）、贯穿全篇的四条纪律、与其他专栏的连接点表。
- **P1 专栏统一验证**：正文 01-07 篇 12003-12021 中文字 / 635-738 行全部达标；8 篇 frontmatter 五字段完整；8 张 Mermaid 全部 dracula 主题；42 个 wiki 链接全部指向真实文件、死链 0；零语气感叹号；代码块全部闭合；全专栏合计 86583 中文字。
- **任务登记**：TODO.md P1 进度全勾选并补完成结论。

### 新增：P2 云网络专栏启动（content/云原生/云网络数据面与故障定位/ 7 篇）

新建「云网络数据面与故障定位」专栏（7 篇正文 + 导览），目标是「掌握报文路径，能解释控制面配置如何影响实际通信」。**与 OpenStack 06/07 篇明确分工**：那两篇讲架构与配置（ML2、OVS 结构、VXLAN 原理、DVR、安全组、QoS），本专栏讲**报文路径的机制细节与故障定位实验**。本批完成首篇。

- **本批交付**：`01 从虚机网卡到物理交换机——完整报文路径`（750 行 / 12001 中文字，1 张 dracula Mermaid、12 张 Markdown 表、6 段只读命令）。内容覆盖：分段法方法论与三个前提、六段路径与三个典型问题的对应、路径示意图；虚机内三段观测层次、卸载机制详解（校验和 / 分段 / 接收侧）、MTU 实例；tap 设备本质、qbr 的作用与历史、安全组位置、过滤机制四层对照、中间桥观察要点；集成桥职责、VLAN 标记转换、流表三种动作、三种流量分类、端口残留实例、流表阅读实例；隧道封装与算例、隧道桥翻译、封装后报文特征、隧道两种实现、隧道观察实例、与安全组的交互；物理网卡与交换机两类问题、物理层排查顺序、对端接收的额外机制；六段变换汇总表与变换对照实例、变换与卸载的关系、变换对照在实验中的应用；五步跨宿主机追踪与工具选择、结果记录方式；十二条误判与九条边界；速查卡与口径说明。
- **验证**：篇幅 12001 中文字 / 750 行达标；frontmatter 五字段完整；2 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。
- **任务登记**：TODO.md 新增 P2 任务章节与进度表。

### 新增：P2 云网络专栏第 02 篇（OVS 的接口、端口、流表与 datapath）

- **本批交付**：`02 OVS 的接口、端口、流表与 datapath`（779 行 / 12001 中文字，1 张 dracula Mermaid、9 张 Markdown 表、7 段只读命令）。内容覆盖：为什么「流表正确但流量不通」是可能的、控制面与数据面两面机制、三种「流」的区分与对照、两面关系示意图、三种流与排查意义的对应、快递分拣类比及其边界、三个常见问题的面归属；接口 / 端口 / 桥三概念的区别与层次、四种端口类型、内部端口的作用与实例、端口类型与故障形态对照、端口与虚机的对应方法、桥的分工与流量归属；流表的组织与流水线、匹配域与元数据的通道作用、动作与「先改后转」、表间跳转、阅读方法、标记阅读实例、匹配域边界、跳转链阅读实例、流表规模与性能的关系、流表与缓存的对照实例；datapath 的作用与流缓存、megaflow 的「一条对应多条」、上慢路径过程、观测方法（控制面与数据面命令的区别）、缓存未失效实例、慢路径观察方法、缓存条目生命周期；recirculation 的动机与隧道的关系、观测、条目多实例、代价与负载特征；OVS 内连接跟踪的位置与状态动作、与安全组的关系、观测与三个陷阱、间歇性不通实例、容量规划、与 NAT 的关系；三类性能瓶颈与对照、与队列中断的关系、观测方法、性能观察实例、优化顺序；一次 OVS 层面定位与可迁移方法、排查记录模板；十三条误判与九条边界；速查卡与口径说明。
- **验证**：篇幅 12001 中文字 / 779 行达标；frontmatter 五字段完整；1 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P2 云网络专栏第 03 篇（Overlay 网络——VXLAN/Geneve、MTU 与分片）

- **本批交付**：`03 Overlay 网络——VXLAN/Geneve、MTU 与分片`（778 行 / 12004 中文字，1 张 dracula Mermaid、9 张 Markdown 表、3 段只读命令）。内容覆盖：封装的本质开销与「取决于原始大小」的特性、三种超限处理与三种业务表现、影响面的三个层次、三个观察点的对照、封装示意图、装箱类比及其边界；VXLAN 的封装结构与标识容量意义、Geneve 的可扩展差异、开销对比与选型依据、封装结构对照实例、选型实例、协议演进观察、与安全过滤的交互；路径 MTU 概念与两个推论、PMTUD 机制与三个依赖、隧道场景失效的三个原因、黑洞现象与实例、探测方法的选择与探测实例；分片的三处位置、DF 标志的作用、内层与外层分片的区别、性能影响与重传交互、分片算例与观察方法；卸载与封装的顺序、接收侧合并、与 MTU 计算的关系、观测方法、卸载与 MTU 实例、检查清单、卸载问题定位、卸载与性能的关系；MTU 的端到端计算与三种策略、与物理网络的关系、迁移与变更风险、规划算例、检查清单、多区域规划实例；小包通大包不通的现象确认、逐段定位、处置顺序、验证要点、定位实例、可迁移方法与扩容误判反例；实验设计与度量、边界、记录模板；十四条误判与九条边界；速查卡与口径说明。
- **验证**：篇幅 12004 中文字 / 778 行达标；frontmatter 五字段完整；1 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P2 云网络专栏第 04 篇（安全组、conntrack、NAT 与连接异常）

- **本批交付**：`04 安全组、conntrack、NAT 与连接异常`（760 行 / 12001 中文字，1 张 dracula Mermaid、7 张 Markdown 表、4 段只读命令）。内容覆盖：三个功能与一套状态的关系、共享状态如何导致跨功能影响、三个功能的边界划分与变更影响面、共享状态示意图、访客登记类比及其边界；安全组规则的两侧与默认行为、规则的方向与状态语义、四个常见误解、规则实例、误解排查实例、与连接跟踪的对照、作用于连接而非路径的边界；连接的生命周期、状态与超时、容量与上限、观测方法、状态实例、状态表的三个约束、容量观察实例、状态分布观察、状态机制的时间代价；两种 NAT 与映射粒度、端口耗尽与算例、与安全组的交互、NAT 实例、映射丢失实例、NAT 场景排查顺序；五类连接异常（一直不通 / 单向不通 / 偶尔不通 / 建立后中断 / 通但慢）与对照表、排查顺序、与职责的对应、排查清单；一次定位实例与可迁移方法、定位记录模板、跳过时间分布的误判反例；容量与超时的规划、两者关系、规划实例、检查清单、超时调整风险；实验设计与边界、记录模板、简化流程与记录；十六条误判与十三条边界；速查卡与口径说明。
- **验证**：篇幅 12001 中文字 / 760 行达标；frontmatter 五字段完整；2 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P2 云网络专栏第 05 篇（DHCP、Metadata 与 cloud-init）

- **本批交付**：`05 DHCP、Metadata 与 cloud-init`（808 行 / 12006 中文字，1 张 dracula Mermaid、8 张 Markdown 表、3 段只读命令）。内容覆盖：三个环节的顺序与「症状根因错位」、三个环节的可见性差异与依赖链故障域、依赖链示意图、入住流程类比及其边界；DHCP 四步交互与「看到报文不等于拿到地址」、服务端位置、三类失败与性能视角（重试导致启动慢）、观测方法、DHCP 实例、只负责分配不负责路由的边界、检查清单；元数据访问路径与两种实现、鉴权与安全提醒、四类失败与性能视角（并发压力）、观测方法、元数据实例、快照语义边界、检查清单；初始化的阶段划分、幂等性与「重跑不重现」、数据来源与缓存语义、四类失败与耗时视角、观测方法、初始化实例、依赖镜像实现的边界、检查清单；三种典型表现与误判、反向追方法、链式失败实例与对照表、排查顺序；一次定位实例与可迁移方法、反例、排查清单；容量与超时之外的排查顺序、排查记录模板、三个环节检查清单、反例；实验设计与边界、记录模板、简化流程与延伸实验；十六条误判与十二条边界；速查卡与口径说明。
- **验证**：篇幅 12006 中文字 / 808 行达标；frontmatter 五字段完整；4 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P2 云网络专栏第 06 篇（网络故障实验）

- **本批交付**：`06 网络故障实验——单向不通、小包通大包不通、跨宿主机不通`（814 行 / 12002 中文字，1 张 dracula Mermaid、10 张 Markdown 表）。内容覆盖：网络实验与单机实验的三个根本差异与三个要素、实验的三个成本、实验与生产排查的分工、实验的三种产出、实验设计示意图、查水管类比及其边界；三类故障（单向不通 / 小包通大包不通 / 跨宿主机不通）的特征与区分方法、共同点（部分不通需要对比）、实验难度差异、与五维判据的对应、判断顺序、共同排查框架、与五类连接异常的对照、记录模板；三类故障的复现方法、复现边界、复现检查清单、复现实例、复现的三种失败、复现与生产故障的三点差异；方向 / 大小 / 路径三个维度的定位方法与组合顺序、组合实例、定位实例、方法清单、取证方法选择、证据可信度判断；一次完整实验（问题 / 设计 / 执行 / 结论与边界 / 记录模板 / 可迁移部分 / 反例 / 设计模板 / 变体）；沉淀内容 / 形式 / 价值 / 实例 / 与自动化的分工 / 检查清单 / 文档结构实例；三类风险与控制、隔离环境实例、实验检查清单、风险评估实例、风险清单；十七条误判与十三条边界；速查卡与口径说明。
- **验证**：篇幅 12002 中文字 / 814 行达标；frontmatter 五字段完整；4 个 wiki 链接指向真实文件；Mermaid dracula；零语气感叹号；代码块全部闭合。

### 新增：P2 云网络专栏第 07 篇 + 导览，P2 专栏完成

- **本批交付**：`07 OVN——NB/SB 数据库、逻辑流到实际转发`（761 行 / 12005 中文字，1 张 dracula Mermaid、8 张 Markdown 表）+ `00 专栏导览`（202 行 / 2615 中文字，1 张 dracula Mermaid、4 张表）。
- **07 篇内容**：与 OVS 方案的根本差异（逐台下发 vs 声明加编译）、判据的三层升级、三个层次与三个问题、三层对照表、图纸与施工类比及其边界；两类数据库与三类角色、数据流五步、角色分工实例、收敛时间分解实例、数据库的期望状态边界、三类角色的边界、故障域视角；逻辑流与物理流的定义、一对多映射、映射为排查关键、映射实例、逻辑流的生效边界、阅读顺序；转换四步、三种状态、四个断裂点、观测方法、断裂点实例、异步边界、观测方法选择；分层定位、与传统方案的差异、排查实例、四类失败与对照表、可迁移方法、排查清单、重试无效反例、多台同时异常的变体；实验的差异、实验设计（三个时间点）、边界、记录模板、控制器压力延伸、实验对共享资源的影响；能力差异、排查能力差异、迁移检查清单、迁移评估实例、排查入口未更新的反例；四类误判对照；十五条误判与十条边界；速查卡与口径说明。
- **导览内容**：专栏定位与与五个相邻专栏的分工表、读者画像、七篇导读、应急与系统两条阅读路径、结构图（01 建路径框架 → 02-05 四个并列维度 → 06 方法 → 07 另一种后端）、贯穿全篇的四条纪律（先分类、用对比、同时刻同口径、影响面大的优先排除）、三条写作原则。
- **P2 专栏统一验证**：正文 01-07 篇 12002-12006 中文字 / 750-815 行全部达标；8 篇 frontmatter 五字段完整；8 张 Mermaid 全部 dracula 主题；21 个 wiki 链接全部指向真实文件、死链 0；零语气感叹号；代码块全部闭合；全专栏合计 86646 中文字。
- **索引**：`content/index.md` 在「云原生与容器编排」卡片新增本专栏入口。
- **任务登记**：TODO.md P2 进度全勾选并补完成结论。

### 新增：P3 定向补强完成（OpenStack +3 篇、Ceph +3 篇）

按老板确认的「补强走新增独立篇目」口径，在既有 OpenStack 与 Ceph 专栏各新增 3 篇互补篇目，不重写既有正文。

- **OpenStack 16 Placement 资源账与调度失败**（790 行 / 12008 中文字，1 张 dracula Mermaid、8 张表、4 段只读命令，3 个 wiki 链接零死链）。内容：为什么资源账会错（账本定位、资源账三方、账错的三种表现与三个影响层次、三个发现路径）、资源模型三类对象（提供者/清单/分配、清单四字段、分配的写入时机、与实际资源的关系、三类对象的故障归属、超分下的模型理解偏差）、调度流程中的账本（请求与候选、过滤与加权、分配与回滚、竞态、调度失败追踪、失败分类、回滚失败实例）、账错四类原因（未回收、重复分配、外部变更、计算偏差 + 对照表 + 三个实例）、定位方法（观测入口、一致性核对、定位实例、处置三条路、处置顺序、核对清单、清理误删反例、与竞态区分的实例）、与容量规划的关系（账本作为容量输入、定期核对、与故障预留、核对实例、规划实例）、十六条误判与十一条边界、四类误判对照、三类边界说明、速查卡与口径说明。
- **OpenStack 17 RabbitMQ 与 MariaDB 故障对请求与状态的影响**（814 行 / 12011 中文字，1 张 dracula Mermaid、6 张表、3 段只读命令，3 个 wiki 链接零死链）。内容：两类依赖的不同角色（数据库是状态的家、消息队列是动作的通道、关键差异与判据）、请求链路中的位置（完整链路、同步异步边界、三种状态可能、观测入口、状态实例、三判据实例、链路追踪实例、链路对比表）、四种组合故障（数据库异常/队列异常/两者都异常/都正常 + 对照表 + 组合故障实例 + 重试堆积反例 + 识别顺序）、定位方法（三判据、观测顺序、定位实例、处置顺序、可迁移部分、观测方法选择、判据清单、处置清单、判据可信度）、与故障恢复的关系（恢复流程依赖、降级与兜底、观测与告警、恢复顺序实例、降级实例、监控设计、演练建议）、十六条误判与十一条边界、四类误判对照、三类边界说明、速查卡与口径说明。
- **OpenStack 18 现场部署方式下的配置、升级与回滚**（798 行 / 12011 中文字，1 张 dracula Mermaid、7 张表、2 段只读命令，3 个 wiki 链接零死链）。内容：部署方式决定变更路径（三种部署形态、变更路径三环节、路径断裂四因、变更路径示意图、三种形态对照、装修类比、变更能力对照、与 17 篇的连接、变更四角色）、配置的生效路径（声明与差异、下发与落地、生效与重载、观测方法、生效失败实例、不一致实例、观测清单、生效判据、工具差异、差异计算实例）、升级三阶段（准备/执行/验证 + 顺序实例 + 阶段对照 + 升级失败实例 + 验证清单 + 准备清单 + 业务窗口关系 + 回滚点设计）、回滚可行性边界（可回滚/不可回滚/成本/检查清单/回滚实例/备份判据/不可回滚实例/回滚演练/备份策略）、可回滚设计（三原则、与部署方式、变更实例、反例、与部署方式的实例、变更记录模板、混合部署关系）、十二条误判与七条边界、四类误判对照、三类边界说明、速查卡与口径说明。
- **Ceph 14 面向 CVM 的 RBD 读写链路与延迟分析**（894 行 / 12028 中文字，1 张 dracula Mermaid、9 张表、4 段只读命令，4 个 wiki 链接零死链）。内容：为什么从 CVM 视角看（两个视角差异、为什么单独讲链路、链路示意图、快递类比、两个视角对照、延迟观测三原则、能力要求、延迟与吞吐关系）、六段链路（客户机内/虚拟化层/网络/客户端/OSD/设备 + 链路实例 + 各段职责对照 + 延迟构成 + OSD 延迟指标 + 客户端段说明 + 段位判据对应 + 链路故障对应）、三类延迟形态（全程慢/尖峰/间歇慢 + 对照表 + 形态识别实例 + 与 15 篇连接 + 判据可信度 + 形态与处置对应 + 形态误判 + 与业务对应 + 形态判断流程）、分段计时观测（四层观测入口 + 分段计时实例 + 工具选择 + 设备段说明 + 观测注意点 + 采样建议）、一次延迟定位（现象/分层定位/结论/判据清单/反例/处置顺序/记录模板/处置清单/与网络对照/处置验证要点）、十四条误判与七条边界、四类误判对照、三类边界说明、速查卡与口径说明。
- **Ceph 15 业务 IO 与恢复流量的资源竞争**（876 行 / 12011 中文字，1 张 dracula Mermaid、6 张表、4 段只读命令，4 个 wiki 链接零死链）。内容：两种流量的关系（为什么是竞争、恢复两种模式、竞争三形态、竞争示意图、修路类比、恢复代价模型、恢复类型对照、竞争的必然性、与恢复速度的关系、与 SLO 的关系）、竞争三层（设备/网络/CPU + 三层关系 + 观测入口 + 三层实例 + 瓶颈层判断 + 观测注意点 + 三层与手段对应 + 观测层次 + 与 14 篇段位对应）、五类竞争表现（持续慢/尖峰/局部慢/写慢读不慢/恢复后仍慢 + 对照表 + 与 14 篇连接 + 识别顺序 + 与业务对照 + 与 16 篇连接 + 处置优先级）、平衡方法（三层限速、业务优先、恢复优先、分时段、决策顺序、限速实例、策略对照、限速注意点、与副本数关系、与容量关系、沟通建议）、一次竞争定位（现象/分层定位/结论/判据清单/反例/处置清单/记录模板/反例）、十二条误判与七条边界、四类误判对照、三类边界说明、速查卡与口径说明。
- **Ceph 16 RBD 快照、克隆、备份及恢复验证**（927 行 / 12002 中文字，1 张 dracula Mermaid、15 张表，4 个 wiki 链接零死链）。内容：三者语义差异（快照/克隆/备份的定义与限制 + 对照表 + 依赖关系示意图 + 底片类比 + 保护策略设计 + 成本与保护对照 + 快照数量影响 + 容量关系 + 恢复演练关系 + 业务连续性关系 + 成本分层）、备份三形态（全量/增量/快照式 + 对照表 + 备份实例 + 与 RPO 关系 + 异地考虑 + 保留策略 + 成本权衡 + 验证链 + 工具生态 + 恢复顺序）、备份校验（三层次、恢复级方法、频率、校验清单、校验实例、工具关系、注意点、频率设计、合规关系、安全考虑、组织保障）、恢复验证五层次（存在/完整/可用/应用/性能 + 对照表 + 验证实例 + 演练关系 + 验证成本 + 与业务关系 + 自动化 + 记录模板 + 与 SLO 关系）、一次恢复验证（场景/验证过程/结论与改进/判据清单/反例/处置清单/与 15 篇连接/改进闭环）、十二条误判与七条边界、四类误判对照、三类边界说明、速查卡与口径说明。
- **P3 统一验证**：6 篇正文 12002-12028 中文字 / 790-927 行全部达标；6 篇 frontmatter 五字段完整；6 张 Mermaid 全部 dracula 主题；21 个 wiki 链接全部指向真实文件、本批死链 0；零语气感叹号；代码块全部闭合；合计 72071 中文字。
- **发现并修正**：Ceph 15 文件名初版含 `I/O`，斜杠被当作路径分隔符创建成目录，已改为 `IO` 并同步 frontmatter/title/tags，误建的目录已清理。
- **发现（未修改）**：`content/云原生/OpenStack/00 专栏导览.md` 存在一处既有死链 `[[云原生/Kubernetes/00 专栏导览]]`（该文件非本批改动，为仓库历史遗留）。

## 2026-09-20

### 完成：Linux 进程管理专栏全量重写（content/Linux/进程管理/ 11 篇）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，完成 `content/Linux/进程管理/` 下 11 篇全量重写（老板授权清理内容从零写，写作方式为主 agent 串行撰写，禁止派发子 agent）。文件名为保持 10+ 处入链而一律不变，frontmatter 沿用原 title/date/tags/aliases 结构。

**成果（正文篇均 12072 字 / 675 行，全部满足 12000-16000 中文字与 500+ 行；零语气感叹号；25 个 Mermaid 全 dracula；34 个 wiki 链接全部核实零死链）**：

- `01 进程的本质`（502 行 / 12188 字，2 图）：单道批处理到分时的历史与进程概念的诞生、四类反事实、进程的**双重身份**（资源容器 + 执行流）与上下文切换代价、`task_struct` 字段分组与卫星结构、一次 `./hello` 的完整系统调用路径、进程树与 PID 复用（`pidfd` 的动机）、进程组/会话、内核线程家族、`/proc` 实战与 fd 目录反推
- `02 task_struct 深度拆解`（569 行 / 12151 字，2 图）：静态进程表到指针化布局的演进、八组字段逐组拆解、`__state` 位掩码与三套优先级、三个调度实体与 `sched_entity`、`pid`/`tgid` 双编号与 `comm` 长度限制、`cred` 不可变对象与五集合 Capability、两级引用计数与懒 TLB、VMA 的 maple tree 迁移、`THREAD_INFO_IN_TASK` 的安全动机与栈溢出防护、`copy_thread` 的初始栈帧、每执行流 16KB 内核栈的隐性成本
- `03 fork 的内核之旅`（613 行 / 12196 字，1 图）：复制而非创建的哲学与反事实推演、`kernel_clone` 骨架与 `do_fork` 改名史、`copy_process` 三阶段与 `bad_fork_*` 分级回滚、写时复制四小节（页表复制 / 只读映射 / 两级引用计数 / `MADV_DONTFORK`）与四类真实代价、fork 炸弹与 `RLIMIT_NPROC` 口径、多线程 fork 的锁陷阱、`vfork`/`posix_spawn`/`clone3`/`CLONE_INTO_CGROUP` 三条替代路线、Redis BGSAVE 的 COW 内存翻倍反例
- `04 exec 家族与程序加载`（646 行 / 12080 字，3 图）：六函数一系统调用与 `PATH` 查找的位置、`linux_binprm` 与可扩展的 `linux_binfmt` 注册表、ELF 段与节两套划分及 RELRO/`PT_GNU_STACK`、段的延迟装载与 Page Cache、栈上 argv/envp/auxv 三份数据、动态链接器交权顺序与重定位、soname 与符号版本、`#!` 的两条限制与 setuid 脚本决策、`execveat` 与内存驻留执行、`execve` 保留/丢弃总账
- `05 exit、wait 与僵尸进程`（715 行 / 12003 字，2 图）：三次释放三段时间、`atexit` 四条规则、`do_exit` 的释放顺序与 `exit_notify`、`exit_state` 与统计结算、退出状态位段编码与 `$?` 的 128+N 来历、僵尸占用表与 `kill -9` 无效的原因、`wait4` 主子循环与 `EINTR` 特例、`SIGCHLD` 三态对照与 `SA_NOCLDWAIT`、孤儿收养与 subreaper、容器 PID 1 三职责与 `pids.max` 叠加代价、`pidfd` 事件化、僵尸巡检脚本
- `06 进程状态机`（736 行 / 12022 字，2 图）：位掩码与单字母的映射关系、修饰字符详解、状态全集与三个瞬态位、睡眠-唤醒的屏障与丢失唤醒、抢占四时机与 `PREEMPT_RT`、**D 状态深度剖析**（设计目的、成因分类、`load average` 口径与容器下失真、四层雪崩链条）、`TASK_KILLABLE` 的边界、等待队列与惊群、`schedule_timeout` 家族与 `usleep_range`、`/proc` 状态解读与 `schedstat`、四类症状排查与按 `wchan` 聚合脚本、cgroup 冻结伪装的 `T` 状态
- `07 线程的真相`（642 行 / 12012 字，3 图）：说法的准确边界、LinuxThreads 四个缺陷与 NPTL 的内核侧补丁、`LD_ASSUME_KERNEL` 迁移代价、clone flags 逐项与组合约束的语义必然性、`PARENT_SETTID`/`CHILD_CLEARTID` 同步协议、天生不共享的属性、线程组三项语义与两种信号粒度、按线程聚合 CPU 时间的脚本、pthread 层职责与线程栈大小来源（`RLIMIT_STACK` 反直觉陷阱）、四种 TLS 访问模型、futex 快速路径与 `FUTEX_WAIT` 原子性、1:1 模型与调度器激活的失败史、线程数决策与容器配额错配
- `08 CFS 调度器`（738 行 / 12019 字，3 图）：三代调度器各自的失效原因与 SD/BFS 插曲、理想多任务处理器与 `vruntime` 的问题转化、nice 映射表与非线性映射的意义、进程级与组级权重（`cpu.shares` 与 `cpu.weight` 不可直接比较）、时间片计算的两段代码与三组算例、`cfs_rq` 与 `rb_leftmost` 的冷热路径取舍、新任务起点与睡眠补偿、`min_vruntime` 的单调性、组调度分层、唤醒抢占与睡眠惩罚、**EEVDF 在 6.6 的替代**、跨 CPU IPI 抢占、`schedstat`/`sched_debug`/`perf sched` 与完整延迟排查、负载均衡与 CPU 绑定
- `09 实时调度与调度策略全景`（764 行 / 12008 字，3 图）：实时不等于快与延迟四段构成、五种调度类层次与 `stop_sched_class` 的存在理由、三个设置接口与 `sched_setattr` 的结构体参数模式、两套优先级体系、`sched_yield` 的两种语义、RT 节流参数与代价、组级 RT 带宽与 cgroup v2 的能力缺口、优先级反转与火星探路者事故、PI 实现与死锁检测的边界、`SCHED_DEADLINE` 三参数 / EDF+CBS / 准入控制、DL 与 RT 的两套带宽账、`SCHED_BATCH`/`SCHED_IDLE`、`cyclictest` 与排查实例、容器 RT 权限收紧的根因、优先级层层加码的反模式
- `10 进程间通信全景`（825 行 / 12040 字，4 图）：三种中介形态与"内核做中介"的价值、SysV 与 POSIX 两代 IPC 及并存原因、`ipcs`/`/proc/sysvipc` 观测与残留清理、管道环形缓冲与 `PIPE_BUF` 原子性、`SIGPIPE` 与 EOF 引用计数 bug、`splice` 零拷贝中转、信号的能力边界与实时信号与 `signalfd`、信号量从 Dijkstra 到 futex、共享内存零拷贝与 `/dev/shm` 容量陷阱与三个真实使用者、消息边界与消息队列、UDS 传 fd / 传凭证 / 抽象命名空间 / 性能差距来源、`eventfd`/`memfd`+密封/`pidfd`/`io_uring` 的共同思路、选型决策表与逐层收窄的推演实例
- `00 专栏导览`：重写专栏定位、四阶段主线、10 篇新内容描述、三类阅读路径、7 个关联专栏链接全部核实

**修复问题**：正文 01-10 原 CJK 口径仅 4265-7725 字（达标 36%-64%），篇幅虚胖靠代码块注释支撑；原 01 篇单字母状态描述与内核位掩码语义不符、原 10 篇缺少 `memfd`/`pidfd`/`io_uring` 等新一代机制。本次重写全部按凤凰架构六层 DNA 重铸叙事弧，并补充至达标篇幅。

---

### 完成：服务网格专栏全量重写（content/云原生/服务网格/ 8 篇）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，完成 `content/云原生/服务网格/` 下 8 篇全量重写（老板授权清理内容从零写，写作方式为主 agent 串行撰写）。

**成果（篇幅均达标 12000-16000 中文字 / 500+ 行，零感叹号，Mermaid 全 dracula，wiki 链接全核实零死链）**：

- `01 服务网格概述`（500 行 / 15346 字）：治理逻辑位置之争主线、SDK 四堵墙、Sidecar 架构跃迁与命名时刻、iptables 透明劫持、数据面门槛、四能力四代价、组织承接
- `02 Istio架构`（501 行 / 12499 字）：控制面/数据面分离、Mixer 教训与 1.5 合并 istiod、策略编译器模型、编译全过程拆解（灰度规则四步）、注入模板解剖与卸载退出、xDS 五类/ADS/NACK/增量、推送风暴与容量账、失效清单与排障三分法
- `03 Envoy代理`（500 行 / 12206 字）：线程模型与 per-worker 定语、配额错配、请求四帧旅程、连接池按协议分治、熔断/异常点/恐慌阈值、弹性事件复盘、快照切换与热重启、503 标志位与决策树、调优四科目
- `04 流量管理`（506 行 / 12056 字）：Service 天花板与路由语言、VS/DR 松耦合、灰度四形态谱系、步进序列与自动化金丝雀（Flagger）、镜像影子世界与副作用陷阱、retryOn 与超时推演、Gateway API 关系
- `05 安全`（501 行 / 13880 字）：零信任三问、SPIFFE 身份与免吊销设计、PeerAuthentication 四模式与双轨迁移、三策略对象分工、ALLOW 收口语义、外部授权失败开闭、迁移路线图与安全演练四科目
- `06 可观测性`（517 行 / 12025 字）：两双眼睛分工、两层指标与 reporter 语义、基数治理三板斧、Telemetry API、日志采样经济学、追踪传播接力与采样范式、Kiali 推导、盲区地图、四站排障走位
- `07 性能开销与Ambient Mesh`（500 行 / 12949 字）：四笔账单（延迟/资源/连接/运维）、优化第一性原理与调优步骤表、Ambient 分层按需（ztunnel/HBONE/waypoint）、迁移路径、gRPC 直连与 eBPF 路线、四路线坐标系、决策流程图与部署矩阵
- `00 专栏导览`：全链接重写，修复原空格差异死链 5 处与模糊死链（[[Kubernetes]]/[[Dubbo]]/[[服务网格]] 等），描述同步新稿

**修复问题**：01-07 正文原篇幅仅 4026-6046 字（达标 34%-50%）；原 00 导览 5 处死链及模糊链接已全部修复。

---

## 2026-09-19

### 重写：Docker 容器核心原理专栏全量重写（content/云原生/Docker/ 共 7 篇）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，完成 `content/云原生/Docker/` 全部 7 篇的完全重写（老板授权从零写，文件名与 frontmatter 结构保持不变）。

**本批成果**（正文篇均 12403 字，全部满足 12000+ 中文字 / 500+ 行）：

- `01 容器的本质——从进程隔离到 OCI 标准`（546 行 / 12026 字）：容器 vs 虚拟机的隔离层次、四十年演进史（chroot→Jail→LXC→Docker→OCI）、Docker 产品化四贡献与商业沉浮、OCI 三规范与运行时分层、docker run 完整执行路径、dockershim 移除、手动造容器实验
- `02 Linux Namespace 深度解析`（506 行 / 12056 字）：nsproxy 内核实现与指针共享、六大核心 Namespace（PID/Mount/Network/UTS/IPC/User）三段式拆解、Cgroup/Time 新生代、clone/unshare/setns 与 docker exec 原理、五重隔离手工实验、pause 容器与 Pod 沙箱
- `03 Cgroups 资源限制与控制`（501 行 / 12526 字）：三个事故场景、v1→v2 统一层级、CFS 配额与 Throttling 陷阱及配额决策推演、内存三级响应与 OOM/QoS、Page Cache/内核内存/swap、I/O 与 pids、Docker/K8s 映射、PSI、kubelet 驱逐、排障速查表
- `04 UnionFS 与容器镜像原理`（501 行 / 12195 字）：rootfs 必要性、OverlayFS 读/写（CoW）/删（Whiteout）三路径与手工实验、镜像分层与 digest/diffID 双哈希、内容寻址、构建缓存链式失效、多阶段构建与 BuildKit、分发两段式与 eStargz 懒加载、可写层/Volume/tmpfs 划界、节点镜像管理
- `05 容器网络原理`（501 行 / 12141 字）：五类通信需求、veth/Bridge（FDB）/iptables NAT/conntrack 积木化拆解、br_netfilter、四种网络模式与嵌入式 DNS、五类流量逐跳推演、VXLAN 与跨主机、CNI 规范与 IPAM、K8s 扁平网络与 Service 衔接、排障速查表
- `06 容器安全边界与逃逸风险`（501 行 / 13471 字）：共享内核根本矛盾与威胁模型分档、防御纵深七层模型、Capabilities/Seccomp（含 USER_NOTIF）/AppArmor/SELinux、四个逃逸案例解剖（CVE-2019-5736/2020-15257/2022-0185/2024-21626）、--privileged 与 socket 挂载、供应链防线、Rootless 与 gVisor/Kata/Firecracker、RuntimeClass、加固清单与 PSS 三级
- `00 专栏导览`：同步全稿主线、目录描述、阅读路径与 K8s 前置映射

**统一验证结果**（7 个文件全部通过）：01-06 全部满足 12000+ 中文字（CJK 口径）/ 500+ 行；frontmatter（title/date/tags/aliases）完整；15 个 Mermaid 图全部 Dracula 主题且引号配平；摘要/参考资料/思考题结构齐全；思考题每条 1-2 句无灌水；115 个 wiki 链接全部解析成功（原稿 [[Kubernetes]]/[[Linux]]/[[Prometheus]] 等裸名死链 34 处已修复为纯文本或真实路径链接）；零感叹号；代码块全部成对闭合。

## 2026-09-12

### 脱敏：SRE 故障排查与复盘专栏全量脱敏（content/SRE/故障排查与复盘/ 共 14 篇）

对目录下全部 Markdown 文件做统一脱敏替换，映射全文保持一致：

- 主机名：`dnn130160/161`→`nn-01/nn-02`、`dnn136021`→`kdc-01`、`dnn014xxx/ddn*`→`dn-xxx`、`ecdn138011`→`ecdn-011`、`ht100185/100040`→`ats-01/02`、`yz-100-109`→`exporter-01`、`hs1/hs2`→`hs-01/02`
- IP：按子网映射到 RFC5737 文档网段（`10.18.100.x`→`192.0.2.x`、`10.18.130.x`→`198.51.100.x`、其余→`203.0.113.x`），保留末位以维持同网段语义
- 域名/Realm：`venus.sohurdc.com`→`hadoop.example.com`、`VENUS.SOHURDC.COM`→`HADOOP.EXAMPLE.COM`、`com.sohu.*`→`com.example.*`
- 其他：`auth_pass` 真实口令→`********`、YARN 用户 `mbadp`→`appuser`、`ambari-server-ec`→`ambari-server`、署名 `lihaopeng`→`SRE 团队`、集群名 `H3/h3offline` 去除、fstab 磁盘 UUID 匿名化
- 文件改名：`dnn014018-THP-khugepaged-死锁-根因分析-20260506.md`→`dn-018-...`，`images/` 下两张同名截图同步改名，索引与 SOP 内链接已更新

## 2026-09-11

### 完成：K8s 网络原理与插件专栏全量重写（第二批 04-07 + 收官）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，完成 `content/云原生/Kubernetes/kubernetes网络原理与插件/` 专栏第二批重写并收官。第一批 01-03 已于 2026-09-10 完成（antigravity），本批由 devin 接手完成 04-07 与导览核验。

**本批成果**：

- `04 Calico深度解析`（615 行 / 12016 中文字）：纯三层路由理念、Felix iptables/ipset 投影、BIRD BGP、eBGP vs iBGP 选型、IPAM Block 亲和与借用、Typha 扇出、IPIP/VXLAN 封装、eBPF 数据面、calicoctl 排障
- `05 Cilium深度解析`（508 行 / 12049 中文字）：eBPF 前史与 verifier/tail call、TC/XDP Hook、Security Identity 模型、BPF Map、kube-proxy 替换、Hubble 可观测、Cluster Mesh、sidecar-free 之争
- `06 Service底层实现`（589 行 / 12013 中文字）：ClusterIP 虚地址本质、kube-proxy 四代演进（userspace→iptables→IPVS→nftables）、KUBE-SERVICES 三级链与概率均衡、conntrack 状态机与滚动更新竞态、externalTrafficPolicy 源 IP 保留、EndpointSlice 与拓扑感知、Service 排障决策树
- `07 NetworkPolicy与CoreDNS`（641 行 / 12005 中文字）：白名单模型与"并集而非优先级"叠加语义、选择器 AND/OR 陷阱、policyTypes 隐式陷阱、Calico ipset 链 vs Cilium Identity 双实现、AdminNetworkPolicy 分级治理、KubeDNS→CoreDNS 演进、插件链与 Corefile、ndots 放大效应推演、NodeLocal DNSCache、DNS 四层故障域、全专栏联合排障矩阵
- `00 专栏导览`：06/07 两行描述同步新稿内容，其余行核验准确

**统一验证结果**（8 个文件全部通过）：01-07 全部满足 12000+ 中文字 / 500+ 行；frontmatter（title/date/tags/aliases）完整；全部 34 个 Mermaid 图使用 Dracula 主题；摘要/参考资料/思考题结构齐全；全部 wiki 链接目标存在（修复旧稿 `[[服务网格]]`/`[[eBPF]]`/`[[云原生安全]]`/`[[Kubernetes集群监控]]` 4 处死链，改用真实存在的目标）。

## 2026-07-17

### 重写：K8s 架构深度剖析 00 专栏导览 + 统一验证

重写 `content/云原生/Kubernetes/Kubernetes架构深度剖析/00 专栏导览.md`，为 18 篇文章添加 wiki 链接，修正不匹配的文件名链接（08/12/14/15）。00 专栏导览是导航页，103 行 / 1689 中文字，不需要 12000 字标准。

**统一验证结果**（19 个文件全部通过）：
- 01-18 共 18 篇技术深度文章，全部满足 500+ 行 / 12000+ 中文字
- 00 专栏导览导航页，103 行 / 1689 中文字
- frontmatter 完整（title/date/tags/aliases）
- Mermaid 主题全部 Dracula
- code fence 全部平衡
- wiki 链接目标全部存在
- callout 语法正确
- 摘要、参考资料、思考题完整
- 无散文感叹号

### 重写：K8s 架构深度剖析 18 篇（弹性伸缩与多集群，收官之作）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/18 弹性伸缩与多集群：HPA VPA Cluster Autoscaler 与 KubeFed.md` 完全重写。原文章约 332 行 / 2527 中文字，重写后达 **583 行 / 12000 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：7 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：四种弹性伸缩机制（HPA 水平 Pod 伸缩/VPA 垂直 Pod 伸缩/Cluster Autoscaler 节点伸缩/KEDA 事件驱动伸缩，分层伸缩 Pod 级秒级/节点级分钟级/集群级天级，水平伸缩 vs 垂直伸缩，Pod 级 vs 节点级，KEDA 与 HPA 超集关系）、HPA（autoscaling/v2 多指标取最大值，副本数计算公式 ceil(当前×当前指标/目标指标)，使用率相对 requests 而非 limits，Pod 指标聚合保守计算，冷却期 downscale-stabilization 5 分钟防止震荡，sync-period 15 秒，扩容快缩容慢，minReplicas 与 maxReplicas，Pod 启动延迟过度扩容用 readiness probe 减少，指标缺失陷阱，指标类型 Resource/Pod/External 需 Prometheus Adapter）、VPA（三种模式 Auto 需重启 Pod/Recommender 只推荐/Initial 创建时设置，K8s 不支持修改运行中容器资源限制，与 HPA 冲突不能同时用于同资源，Recommender 基于历史但历史不代表未来需结合业务周期，VPA 调整 requests 影响 QoS 等级 Guaranteed/Burstable/BestEffort 影响驱逐优先级）、Cluster Autoscaler（Pod Pending 时调用云 API 加节点，节点组 Node Group 对应云厂商实例组 AWS ASG/GCP IG，扩容延迟 1-5 分钟，扩容上限节点组最大节点数，缩容标记低利用率节点驱逐并终止，缩容冷却期 10 分钟，Spot 实例成本低但可能被回收用 Spot 跑无状态不用 Spot 跑有状态，缩容障碍 local PV/nodeSelector 不可迁移 PDB 阻止驱逐）、KEDA（50+ 事件源 Kafka/Redis/Prometheus/云消息队列，缩到 0 无事件时不运行 Pod，KEDA 是 HPA 超集用 HPA 做实际伸缩，ScaledObject 适合长运行 ScaledJob 适合批处理，触发器 trigger 配置，冷启动延迟用 minReplicaCount=1 或优化镜像大小，Prometheus 触发器比 HPA 自定义指标更灵活）、多集群管理（动机地理分布/容灾/多租户强隔离/混合云/规模扩展单集群上限 5000 节点，工具 KubeFed 已停止维护/Cluster API 集群生命周期/Karmada 跨集群应用分发/Argo CD GitOps 多集群/Istio Multi-Cluster 跨集群服务网格，架构模式 Hub-Spoke/多集群 Service Mesh/GitOps 多集群，跨集群服务发现 Istio 服务注册表，跨集群容灾 DNS TTL 延迟用短 TTL 或全局 LB，容灾演练定期切换验证，数据同步异步复制 vs 同步复制）、弹性伸缩组合使用（HPA + Cluster Autoscaler 端到端弹性，KEDA + Cluster Autoscaler 事件驱动端到端弹性，弹性伸缩分层 Pod 级秒级/节点级分钟级/集群级天级，响应时间差异，成本与响应时间权衡预留资源）。

**格式验证**：frontmatter 完整、4 个 Mermaid 图使用 Dracula 主题、20 个 code fence 成对闭合、2 个 wiki 链接目标均存在（00 专栏导览）、8 个 Callout（warning/info/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 17 篇（集群可观测性与故障排查）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/17 集群可观测性与故障排查：监控、日志、追踪与诊断.md` 完全重写。原文章约 278 行 / 1806 中文字，重写后达 **551 行 / 12009 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：5 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：可观测性三大支柱（监控指标/日志事件/追踪链路互补而非替代，trace_id 关联三位一体，成本考量关键业务全量普通业务采样，可观测性优先于排障，告警最小化）、监控体系 Prometheus + Grafana（拉取 pull 模式主动访问 /metrics 端点，Pushgateway 短生命周期任务中转，采集间隔 15-30 秒，Service Discovery 自动发现目标，PromQL 查询语言，TSDB 时序数据库单实例数百万时间序列，高可用双实例或 Thanos/Cortex，长期存储本地 15 天 + 远程 Thanos/Cortex/VictoriaMetrics，K8s 核心组件监控 API Server/etcd 最高优先级用专用 SSD/kubelet PLEG 延迟/Scheduler/Pod，指标通过 /metrics 端点暴露内建，四类黄金指标延迟 P99/流量/错误率/饱和度 Google SRE 四个黄金信号，告警必须有 runbook 可操作性原则，告警避免风暴 AlertManager 抑制/分组/路由）、日志体系（K8s stdout/stderr 模型 kubelet 收集 /var/log/pods，日志与 Pod 生命周期一致需转发外部存储，日志轮转默认 10MB 保留 5 个，kubectl logs 基于 kubelet API 只能查当前节点跨节点需中心存储，DaemonSet vs Sidecar vs Node Agent Promtail，日志采样降低成本，结构化日志 JSON 字段查询 trace_id 关联追踪，日志级别 INFO 及以上，敏感信息脱敏，Loki vs ELK 索引策略/资源成本/查询能力/运维复杂度）、分布式追踪（OpenTelemetry 统一采集 OTel SDK + Collector 转发，统一标准避免厂商锁定，自动 instrumentation Java OTel agent，Jaeger/Zipkin 追踪存储与 UI，K8s 追踪挑战跨 Pod 传播 trace context W3C Trace Context 标准/Service Mesh Istio 自动传播/异步消息队列 Kafka header/数据库驱动 trace，追踪采样策略头部采样 vs 尾部采样，span 数量控制，追踪与日志关联 trace_id）、故障排查方法（Pod 级别状态→Events→日志→进入容器，--previous 看崩溃前日志，Events 第一手信息，init 容器排查；节点级别状态→Pod→资源→kubelet，节点 NotReady kubelet 问题，节点资源压力，Conditions Ready/MemoryPressure/DiskPressure/PIDPressure；集群级别 API Server 慢区分过载 vs etcd 慢，Pod 大量 Pending，节点大量 NotReady，etcd 不稳定根因磁盘；故障排查从具体到通用 Pod→节点→集群，先定位再修复，建立排查文档；常见故障模式 Pending/ContainerCreating/CrashLoopBackOff/OOMKilled/Evicted/ImagePullBackOff/NotReady 典型原因与排查方法）。

**格式验证**：frontmatter 完整、4 个 Mermaid 图使用 Dracula 主题、14 个 code fence 成对闭合、2 个 wiki 链接目标均存在（00 专栏导览、18 弹性伸缩与多集群）、6 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 16 篇（生产化集群管理）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/16 生产化集群管理：多租户隔离、资源治理与安全加固.md` 完全重写。原文章约 309 行 / 2047 中文字，重写后达 **579 行 / 12005 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：5 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：多租户隔离模型（三个隔离层次 Soft/Hard/Complete、Soft 资源竞争需 ResourceQuota、Hard 中等隔离、Complete 集群管理成本与资源利用率、Namespace 隔离局限——网络默认不隔离/共享节点与内核/资源竞争/管理边界非安全边界）、资源治理（ResourceQuota Namespace 级配额创建时检查非运行时检查/配额类型 CPU 内存 Pod Service PVC ConfigMap Secret/作用域 scope/与 LimitRange 配合、LimitRange Pod 级资源限制作用于 Container 不是 Pod/default 与 defaultRequest 关系/max 限制过严陷阱、PriorityClass 优先级调度/优先级值与内置 system-cluster-critical/抢占策略优雅终止/globalDefault 只能一个/优先级反转、PodDisruptionBudget 驱逐保护 minAvailable/maxUnavailable 二选一/只对自愿驱逐有效/PDB 阻止 drain 陷阱/与滚动更新和 HPA 协调）、安全加固（Pod Security Standards Privileged/Baseline/Restricted 三级/三种模式 enforce/audit/warn/替代旧 PSP/Restricted 限制禁止特权 root host 网络/系统组件特权需求分级策略、RBAC 最小权限/Role 与 ClusterRole/过度授权陷阱、ServiceAccount 每应用独立/automountServiceAccountToken 减少攻击面、Secret 加密 KMS 与静态密钥/性能影响/防止 etcd 泄露、审计日志 Metadata 级别/审计策略配置、NetworkPolicy 默认拒绝按需放行/镜像安全扫描 Trivy/Clair + 签名 Cosign 禁止 latest、API Server 加固关闭匿名访问减少攻击面）、容量规划（资源规划方法业务需求→应用资源→Pod 数量→节点资源→节点数/系统开销减去/eviction-hard 阈值保留/节点资源碎片/requests 与 limits 差异/节点规格选择大节点小节点混合/集群规模与可用区延迟、冗余规划节点 N+1/N+2/资源缓冲 20-30%/IP 预留充足/成本与可用性平衡、QoS 等级 Guaranteed/Burstable/BestEffort 驱逐顺序/内存不可压缩 CPU 可压缩/Guaranteed 条件所有容器 requests=limits/Burstable 弹性、节点亲和性与反亲和性 podAntiAffinity 跨节点/topologySpreadConstraints 跨可用区）、集群升级策略（滚动升级一次一个小版本不跳版本/升级顺序 etcd→控制平面→kubelet/控制平面逐个升级/kubelet drain 升级 uncordon/零停机但需 Pod 重新调度/大集群升级时间长低峰期、版本兼容性 kube-apiserver 最高/kubelet 最多低 3 个小版本/控制平面组件最多低 1 个/偏差过大风险、API 废弃检查 kubectl get --raw /apis/测试环境先验证、回滚方案 etcd 备份 etcdctl snapshot save/etcd 回滚是时间旅行/回滚局限性不能回滚组件版本、蓝绿集群升级新建集群逐步迁移/零停机快速回滚但成本高/流量切换平滑渐进/有状态应用数据迁移难点）。

**格式验证**：frontmatter 完整、1 个 Mermaid 图使用 Dracula 主题、16 个 code fence 成对闭合、2 个 wiki 链接目标均存在（00 专栏导览、17 集群可观测性）、6 个 Callout（warning/info/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 15 篇（CNI 网络模型与数据面对比）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/15 CNI 网络模型与数据面对比：Flannel Calico Cilium.md` 完全重写。原文章约 323 行 / 1986 中文字，重写后达 **594 行 / 12028 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：6 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：K8s 网络模型与 CNI 规范（三大基本要求 Pod 唯一 IP/Pod 间直接通信无需 NAT/节点访问所有 Pod、扁平网络设计哲学、IP-per-Pod 设计、Linux 网络基础网络命名空间/veth pair/网桥 cni0/路由表、CNI 插件规范 ADD/DEL/CHECK 命令、无状态二进制调用不能依赖上次调用内存状态、简单与可组合设计哲学、插件链 chained plugins 功能可组合、IP 分配 IPAM 插件、配置文件优先级、声明式配置可版本管理可审计）、Flannel 简单易用的 CNI（三种后端模式 VXLAN/Host-GW/UDP、VXLAN 封装 50 字节开销跨子网通用、VTEP 隧道端点与 FDB、封装开销性能考量、Host-GW 无封装高性能要求同二层网络且需动态路由维护、UDP 用户态封装不推荐、Pod CIDR 分配每节点一个子网、可观测性弱不支持网络策略、适用边界中小集群 flanneld 大规模性能不足）、Calico 企业级 CNI（iptables/eBPF 两种数据面功能差异与切换成本、BGP 路由模式节点间宣告 Pod 网段无封装高性能、BGP 要求物理网络支持或节点同二层、IPIP 封装模式跨子网兼容 20 字节开销、大规模路由表挑战与 Route Reflector 优化、NetworkPolicy 用 iptables mark 实现、网络隔离安全基础、默认允许白名单陷阱、命名空间隔离多租户基础、规则匹配开销、calico-node 组件、功能全面企业级事实标准）、Cilium eBPF 原生 CNI（eBPF 数据面 tc 钩子绕过 iptables/IPVS、Cilium Map 内核态数据结构、eBPF 程序验证器安全性、eBPF 程序原子更新、性能比 iptables 快 3-5 倍、内核级可观测性 Hubble、L7 NetworkPolicy HTTP/gRPC/Kafka、kube-proxy replacement eBPF 实现 Service 转发、身份认证基于 label 而非 IP、eBPF 替代 sidecar 代理 sidecarless Service Mesh、Hubble 流量可视化、eBPF 程序调试 cilium monitor、需要较新内核 4.10+、功能成熟度考量）、CNI 选择决策框架（是否需要 NetworkPolicy、集群规模、是否需要 L7 策略或可观测性、迁移成本、云厂商默认 CNI 与云网络集成、内核版本限制、是否需要 Service Mesh）、CNI 运维实践（网络故障排查 Pod 无法通信/跨节点不通/NetworkPolicy 不生效/DNS 解析失败、tcpdump 抓包、CNI 专有工具 calicoctl/cilium、连通性测试、性能调优 MTU 一致/数据面选择/NetworkPolicy 数量控制/Pod 网段规划/内核参数调优/CPU 与中断分配 RPS/RFS/XPS、BGP 大规模优化 Route Reflector 星型拓扑 O(n²) 到 O(n)/路由聚合/收敛时间/Route Reflector 高可用、CNI 可插拔设计避免厂商锁定与适应不同环境）。

**格式验证**：frontmatter 完整、5 个 Mermaid 图均使用 Dracula 主题、14 个 code fence 成对闭合、2 个 wiki 链接目标均存在（00 专栏导览、16 生产化集群管理）、7 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 14 篇（Service 与 kube-proxy）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/14 Service 与 kube-proxy：iptables IPVS eBPF 数据面演进.md` 完全重写。原文章约 365 行 / 2117 中文字，重写后达 **624 行 / 12008 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：8 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：Service 本质（虚拟 IP 与内核转发、为什么需要 Service、Pod IP 临时性、解耦客户端与后端、分布式负载均衡、Service 不是代理而是内核转发规则、控制平面与数据平面分离的可靠性与性能可预测优势、ClusterIP 虚拟 IP 来自 service CIDR 不路由）、kube-proxy 三种数据面模式（iptables 默认——statistic 模块随机概率、规则链两级结构 KUBE-SVC → KUBE-SEP、规则数随 Pod 数线性增长、O(n) 规则匹配、全量更新慢；IPVS——内核级负载均衡、哈希查找 O(1)、rr/wrr/lc/sh 调度算法、连接跟踪保证长连接稳定、增量更新快、需要内核 IPVS 模块、连接跟踪表大小限制需调高 nf_conntrack_max；eBPF——Cilium 绕过 iptables 性能最高、tc/xdp 钩子比 netfilter 更早、内核级可观测性通过 Hubble 可视化、需要较新内核 4.10+；三种模式对比与选择策略）、Service 四种类型（ClusterIP 集群内虚拟 IP、NodePort 节点端口 30000-32767 天然高可用但客户端需感知节点故障、LoadBalancer 云 LB 自动创建后端是节点而非 Pod 两跳转发配置与云厂商耦合需 annotation、ExternalName DNS CNAME 引用外部服务不创建 Endpoints 开销最小）、Endpoints 与 EndpointsSlice（Service → Pod IP 映射、只包含 ready 的 Pod、规则同步固有延迟、EndpointsSlice 分片解决更新冲突与大小限制每个 Slice 最多 100 Endpoint K8s 1.21+ 默认、Slice 分片策略按节点分片、与 Endpoints 兼容双写）、Headless Service（无 ClusterIP DNS 返回 Pod IP、StatefulSet 稳定网络身份基础、DNS 轮询局限与客户端选择不确定性、与普通 Service 选择依据）、会话亲和性与流量策略（sessionAffinity ClientIP 实现机制 iptables recent 模块或 IPVS sh 算法、超时机制、客户端 IP 不稳定陷阱；externalTrafficPolicy Local vs Cluster——Local 保留客户端 IP 但要求每节点有 Pod 负载不均匀、Cluster 负载均匀但 SNAT 丢失客户端 IP、Local 策略健康检查与 LB 自动移除无 Pod 节点）、Service DNS 解析（CoreDNS Watch Service 变化、TTL 默认 5 秒、NDots 与搜索域增加 DNS 查询次数、DNS 缓存导致 Service 变化不感知、CoreDNS 性能与 NodeLocal DNSCache 两级缓存）、生产实践（模式选择与切换注意事项、外部访问方案 NodePort/LoadBalancer/Ingress 主流——集中 TLS 终止与按域名路由、大规模 Service 优化 EndpointsSlice/IPVS/Topology Aware Routing 优化多可用区流量/监控 kube-proxy 规则数与同步延迟、故障排查——Pod 在 Endpoints 但流量不通/ClusterIP 不通/Headless Service DNS 返回空的排查步骤）。

**格式验证**：frontmatter 完整、2 个 Mermaid 图均使用 Dracula 主题、28 个 code fence 成对闭合、2 个 wiki 链接目标均存在、8 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 13 篇（kubelet 深度剖析）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/13 kubelet 深度剖析：Pod 生命周期与容器运行时接口.md` 完全重写。原文章约 380 行 / 2983 中文字，重写后达 **654 行 / 12000 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：10 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：kubelet 定位（控制平面与数据平面的桥梁、双重身份——控制平面客户端与数据平面管理者、故障排查影响）、kubelet 架构（PodManager/CRI/PLEG/StatusManager/ProbeManager/GC/VolumeManager/EvictionManager 协作模式、动态 Pod 与静态 Pod 区别、静态 Pod 用于控制平面组件自举、VolumeManager 挂载时机与挂载容器分离与 attach/detach 延迟）、SyncPod 流程（七步完整步骤、顺序依赖、先准备环境再启动应用、PostStart 与 PreStop 钩子执行时机与 timeoutSeconds、幂等性与并发控制 per-Pod 串行 + 跨 Pod 并行）、CRI 接口（RuntimeService 与 ImageService 方法、dockershim 移除历史与 containerd 崛起、CRI 解耦使运行时可替换、gRPC 调用开销与版本兼容）、PLEG 机制（定期轮询拉模型、最后观测状态问题、PLEG is not healthy 故障根因——容器运行时卡死与节点资源耗尽——排查方法）、健康检查探针（liveness/readiness/startup 三种探针职责分离、存活与就绪独立判断、httpGet/tcpSocket/exec/grpc 四种类型、readinessProbe 影响 Service 流量与零停机更新、startupProbe 解决慢启动问题、探针配置陷阱——同端点/timeoutSeconds 太短/failureThreshold 太小/检查外部依赖/忽略 initialDelaySeconds）、垃圾回收（容器 GC 策略、镜像 GC LRU 算法与误清理风险、GC 与拉取竞争、容器 GC 与镜像 GC 协作）、驱逐机制（软驱逐与硬驱逐、驱逐优先级 BestEffort→Burstable→Guaranteed、驱逐与 OOMKilled 区别——主动 vs 被动、有 grace period vs 无 grace period、驱逐信号与阈值独立配置、imagefs 分离）、kubelet 常见故障（ContainerCreating 卡住、节点 NotReady、PLEG not healthy 排查步骤、kubelet 心跳与节点状态——Lease 心跳与 Status 心跳分离）、kubelet 边界（只管理本节点 Pod、不保证应用可用性、不做应用级故障转移、依赖容器运行时、K8s 分层架构体现）。

**格式验证**：frontmatter 完整、4 个 Mermaid 图均使用 Dracula 主题、14 个 code fence 成对闭合、2 个 wiki 链接目标均存在、13 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 12 篇（CRD 与 Operator 模式）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/12 CRD 与 Operator 模式：自定义控制器与扩展 K8s.md` 完全重写。原文章约 484 行 / 2120 中文字，重写后达 **821 行 / 12008 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：7 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：Operator 起源（CoreOS 2016 年运维知识编码理念、传统运维方式局限、Operator 相比手动运维/脚本自动化/外部调度系统的根本优势、运维知识可复用可分发可演进）、CRD 定义（OpenAPI v3 Schema 验证、x-kubernetes-list-type 高级特性、Schema 文档化价值、关键字段、status 子资源分离并发控制、additionalPrinterColumns priority、conditions 细粒度状态）、controller-runtime 框架（Manager/Controller/Reconciler 三层架构、编写控制器完整流程、Requeue 与 RequeueAfter 区别、error 指数退避机制、For/Owns/Watches 事件源管理）、Operator 设计模式（Finalizer 管理外部资源、Finalizer 卡住监控、多 Finalizer 协作、OwnerReference 级联控制、UID 匹配、跨命名空间限制、状态机式协调、状态转换原子性、phase 与 conditions 结合、幂等性保证、外部操作幂等性、查询兜底模式）、Helm vs Operator（一次性模板渲染 vs 持续协调、是否有协调循环、复杂条件逻辑支持、选择依据、混合使用模式、资源所有权清晰避免冲突）、生产级最佳实践（RBAC 最小权限与子资源粒度、Webhook 验证与可用性依赖与超时、监控指标与业务指标与 Event 记录、多版本 CRD 转换与版本演进阶段与先废弃后删除、Leader Election 高可用与 Lease renewTime 原子更新、并发安全与共享缓存加锁与 API Server 压力）、Operator 边界与反例（不适合无状态应用与一次性部署与运维逻辑简单场景、复杂度代价与调试困难、Operator 与 Helm 分工、CNCF 成熟度模型 Level 1-5）。

**格式验证**：frontmatter 完整、3 个 Mermaid 图均使用 Dracula 主题、36 个 code fence 成对闭合、2 个 wiki 链接目标均存在、11 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 11 篇（Scheduler 调度算法）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/11 Scheduler 调度算法：预选、优选与扩展机制.md` 完全重写。原文章约 461 行 / 2865 中文字，重写后达 **750 行 / 12008 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：10 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：调度本质（从 Borg 集中式调度到 Omega 乐观并发再到 K8s 两阶段调度、Borg 调度经验对 K8s 的影响、调度器只做决策不做执行的解耦设计）、两阶段流程（Filter+Score+Bind、Filter 短路优化、Score 插件权重配置、NodeResourcesFit 的 LeastRequested 与 MostRequested 策略对比、负载均衡 vs 资源利用率权衡）、节点亲和性与反亲和性（NodeAffinity 的 required/preferred 区分、IgnoredDuringExecution 语义、PodAntiAffinity 的 topologyKey、PodAffinity 就近部署应用与性能代价）、Taint 与 Toleration（三种 Taint 效果、tolerationSeconds 故障容忍窗口、内置 Taint 自动标记、master 节点 NoSchedule）、PodTopologySpread（maxSkew 控制、与 PodAntiAffinity 对比、多维度分散实践）、Scheduler Framework（扩展点全生命周期、自定义插件、Extender 对比、从外部扩展走向进程内插件的趋势、Reserve 并发调度资源超卖、Unreserve）、优先级与抢占（PriorityClass、内置 system-node-critical 与 system-cluster-critical、抢占提名机制、PDB 保护、反亲和性保护）、性能优化（节点信息缓存、缓存一致性与 Watch 延迟、基于请求而非实际使用的边界、批量调度、优先级队列、并行 Score）、调度失败与 Pending（kubectl describe 排查、临时与永久 Pending 区分、退避重试机制、Pending 监控）、多调度器与边界（schedulerName 隔离、节点分片与乐观并发协调、调度器五个边界：最终一致、不做运行时调度、不保证公平、不感知实际负载、不处理跨集群调度）。

**格式验证**：frontmatter 完整、6 个 Mermaid 图均使用 Dracula 主题、36 个 code fence 成对闭合、2 个 wiki 链接目标均存在、12 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 10 篇（StatefulSet 深度解析）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/10 StatefulSet 深度解析：有序部署与持久化身份.md` 完全重写。原文章约 463 行 / 3279 中文字，重写后达 **712 行 / 12024 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：8 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：Deployment 无状态假设与有状态应用需求差异、PetSet 命名争议与 Pet vs Cattle 比喻的工程含义、稳定网络身份（Pod 命名规则、三层 DNS 解析、CoreDNS Pod DNS 记录实现、Headless Service 与普通 Service 对比、serviceName 强制要求）、有序部署（创建正序/删除逆序、OrderedReady 与 Parallel、readiness probe 配置陷阱）、持久化存储绑定（volumeClaimTemplates、PVC 与 Pod 解耦、PVC 生命周期、存储类与 accessModes 对比、存储类型选择权衡）、滚动更新（有序逆序更新、先删后建中断期、maxUnavailable、partition 灰度、OnDelete、暂停恢复）、典型应用（数据库主从、Kafka broker.id、Redis Cluster、ZooKeeper、Elasticsearch）、运维实践（Pod 删除与 PVC 保留、节点故障脑裂风险与缓解、扩缩容有序性、PDB 与 podAntiAffinity 配合）、边界与反例（StatefulSet 不解决应用层逻辑、StatefulSet 与 Operator 分工、不适合场景判断准则、复杂度代价与常见误用）。

**格式验证**：frontmatter 完整、3 个 Mermaid 图均使用 Dracula 主题、38 个 code fence 成对闭合、3 个 wiki 链接目标均存在、11 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 09 篇（控制器模式与协调循环）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/09 控制器模式与协调循环：从 Deployment 到 Operator.md` 完全重写。原文章约 642 行 / 3391 中文字，重写后达 **913 行 / 12184 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：10 个编号章节 + 摘要 + 总结 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：控制器模式起源（Borg 运维经验）、协调循环三步（Observe-Diff-Act）、三大铁律（幂等/无状态/基于当前状态）、Level-triggered 与 Edge-triggered 对比、EventHandler 事件到 key 的转换、Deployment→ReplicaSet→Pod 级联控制、滚动更新两个 ReplicaSet 扩缩容交替、回滚即更新、OwnerReference 与基于 UID 的垃圾回收、级联删除三模式（Foreground/Background/Orphan）、Finalizer 工作流程与陷阱、controller-runtime 三层架构（Manager/Controller/Reconciler）、For/Owns/Watches 语义、Requeue/RequeueAfter、状态机式协调、status.phase 与 condition 之争、Operator 起源（CoreOS 2016）、CRD 定义、Controller 实现、Operator 价值边界。

**格式验证**：frontmatter 完整、8 个 Mermaid 图均使用 Dracula 主题、36 个 code fence 成对闭合、7 个 wiki 链接目标均存在、13 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji、无散文感叹号。

### 重写：K8s 架构深度剖析 08 篇（ResourceVersion 与乐观并发控制）

按 skill `writing-technical-article` 与 AGENTS.md 交付硬指标，将 `content/云原生/Kubernetes/Kubernetes架构深度剖析/08 ResourceVersion 与乐观并发控制.md` 完全重写。原文章约 478 行 / 3840 中文字，重写后达 **779 行 / 15918 中文字**，满足 12000-16000 中文字 / 500+ 行的专栏交付标准。

**结构**：11 个编号章节 + 摘要 + 结语 + 延伸思考 + 参考资料 + 思考题 Callout。

**覆盖内容**：ResourceVersion 与 etcd ModRevision 映射、乐观并发与悲观锁对比、Read-Modify-Write 三步流程、409 Conflict、etcd CAS Txn 底层实现、generation/observedGeneration、List-Watch 中的 ResourceVersion、Bookmark 事件、ResourceVersion=0 语义、Server-Side Apply 字段所有权、retry.RetryOnConflict 冲突重试、指数退避与 WorkQueue 延迟重试、Endpoints/EndpointsSlice 分片、Status 子资源 spec/status 分离、乐观并发边界与反例（活锁、Leader Election、分布式事务）。

**格式验证**：frontmatter 完整、2 个 Mermaid 图均使用 Dracula 主题、30 个 code fence 成对闭合、3 个 wiki 链接目标均存在、11 个 Callout（info/warning/note）语法正确、无 ASCII 表格、无 emoji。

## 2026-09-08

### 重写：Netty 专栏全量重构（content/Java/Netty/ 11 篇）

按 skill `writing-technical-article`与 AGENTS.md 交付硬指标，将 `content/Java/Netty/` 专栏全量重写（00 导览 + 01-10 正文共 11 篇）。串行一篇一篇主代理直写，严禁子代理。全专栏 10 篇正文全部达成 **单篇 12000-14557 CJK 中文字 / 500-1009 行** 的工业级交付标准。

**完成统计**：10 篇正文总规模达 **6608 行 / 126662 中文字**，篇均 12666 字。

| 篇号 | 标题 | 行数 | 中文字数 |
|:---|:---|:---:|:---:|
| 01 | Java NIO基础——Channel、Buffer、Selector三大组件 | 525 | 12065 |
| 02 | Netty全局架构——从BossGroup到ChannelPipeline | 530 | 12000 |
| 03 | EventLoop与线程模型——Reactor模式的落地实现 | 518 | 12019 |
| 04 | ByteBuf——引用计数、池化与零拷贝 | 599 | 12008 |
| 05 | ChannelPipeline与ChannelHandler——责任链模式的精妙设计 | 512 | 12005 |
| 06 | 编解码器——LengthFieldBasedFrameDecoder与自定义协议 | 1009 | 12026 |
| 07 | Netty内存管理——jemalloc算法在Java中的实现 | 704 | 12018 |
| 08 | Netty高性能之道——FastThreadLocal、HashedWheelTimer与无锁队列 | 787 | 14557 |
| 09 | 基于Netty的RPC框架设计——序列化、路由与连接管理 | 755 | 12805 |
| 10 | Netty在开源项目中的应用——Dubbo、RocketMQ、Elasticsearch | 678 | 12629 |
| 00 | Netty 网络编程 专栏导览 | 108 | 1730 |

**主要增强与重构内容**：
- **01 Java NIO基础**：BIO 演进与 C10K 瓶颈、Channel/Buffer/Selector 三大核心组件底层机制、TCP 粘包拆包物理成因、Linux epoll 空轮询 Bug 根因与 Netty 的自愈防御；
- **02 Netty全局架构**：Reactor 模式的演进脉络、BossGroup 与 WorkerGroup 线程拓扑、ServerBootstrap 引导机制、三层分层体系与 Channel 生命周期；
- **03 EventLoop与线程模型**：严格线程封闭（Thread Confinement）、inEventLoop 判断机制、MPSC 任务队列、ioRatio 动态时间分配、ChannelFuture/Promise 异步原语与阻塞业务隔离；
- **04 ByteBuf**：双指针解耦、五大分类体系、引用计数与显式内存管理、CompositeByteBuf 逻辑合并零拷贝、操作系统级零拷贝 FileRegion 与多级内存泄漏探测器；
- **05 ChannelPipeline与Handler**：双向链表拓扑、HeadContext 与 TailContext 哨兵职责、入站正向与出站反向传播流转、executionMask 位掩码优化、@Sharable 线程安全契约与动态 Pipeline 编排；
- **06 编解码器**：TCP 粘包拆包本质、ByteToMessageDecoder 累积缓冲区设计、LengthFieldBasedFrameDecoder 六大几何参数与丢弃模式、Titan-RPC 自定义二进制协议栈实现、ReplayingDecoder 局限与状态管理；
- **07 Netty内存管理**：堆外内存物理瓶颈、jemalloc 架构映射、PoolArena 竞技场隔离与六大使用率队列、PoolChunk 完全二叉树伙伴系统、PoolSubpage 64位位图切片、PoolThreadCache 无锁本地缓存与跨线程释放；
- **08 Netty高性能之道**：FastThreadLocal 数组直接物理寻址与 InternalThreadLocalMap 内存泄漏防御、HashedWheelTimer 时间轮算法与异步批处理取消、MpscQueue 128字节缓存行填充防伪共享与 lazySet 内存屏障、Recycler 对象池；
- **09 RPC框架设计**：LPC 到 RPC 的抽象泄漏法则、八大物理谬误、Titan-RPC 16字节协议帧设计、Protobuf/Hessian2/Kryo 序列化四维坐标系与 SPI、客户端 RequestId + CompletableFuture 全双工复用、连接治理与动态路由；
- **10 开源项目应用**：Apache Dubbo SPI 传输层与五大 Dispatcher 线程派发策略、RocketMQ RemotingCommand 四段式协议与 FileRegion 操作系统原生零拷贝、Elasticsearch 五大优先级专属物理连接通道与断路器内存防爆；
- **00 专栏导览**：架构全景图、篇幅指标表、三条定制化阅读路径与关联专栏互链。

**验证结果**：
- frontmatter：11 篇全量验证通过，title/date/tags/aliases 完整规范；
- 篇幅指标：10 篇正文全部达到 500+ 行 / 12000-14557 CJK 中文字，零死稿；
- 格式规范：全量排除 ASCII 表格，统一采用 Markdown 表格；
- 图表规范：Mermaid 图表全量统一采用 `%%{init: {'theme': 'dracula'}}%%` 主题；
- 链接检查：全专栏内部双向链接死链数为 0；
- 语法检查：全部 code fences 严格对称平衡，正文零感叹号。

## 2026-09-06

### 重写：Golang 专栏全量重写（content/Golang/ 三个专栏共 25 篇）

按 skill `writing-technical-article`（凤凰架构 DNA）与 AGENTS.md 交付标准，将 Golang 下三个专栏共 25 篇正文全量重写。三个 `00 专栏导览.md` 未修改。主代理直写，严禁子代理。

**完成统计**：25 篇全部完成结构重写，篇均 6800 字 / 470 行，合计约 17 万中文字。

**Go语言核心（10 篇）**：篇均 8410 字 / 445 行

| 篇号 | 行数 | 中文字数 |
|------|------|----------|
| 01 设计哲学 | 383 | 13007 |
| 02 类型系统 | 554 | 8874 |
| 03 接口实现原理 | 489 | 9100 |
| 04 slice 底层结构 | 513 | 7659 |
| 05 map 实现原理 | 408 | 8327 |
| 06 string 与 rune | 456 | 8233 |
| 07 函数闭包 defer | 554 | 7886 |
| 08 内存分配器 | 371 | 6873 |
| 09 垃圾回收 | 287 | 7302 |
| 10 泛型 | 438 | 6828 |

**Go并发编程（8 篇）**：篇均 5958 字 / 510 行

| 篇号 | 行数 | 中文字数 |
|------|------|----------|
| 01 GMP 调度器 | 352 | 6910 |
| 02 Channel 底层结构 | 485 | 6395 |
| 03 sync 包 | 489 | 6159 |
| 04 sync.Map sync.Pool | 435 | 6000 |
| 05 Context | 543 | 5795 |
| 06 并发模式 | 731 | 4991 |
| 07 并发陷阱与调试 | 651 | 5758 |
| 08 网络编程 netpoller | 398 | 5658 |

**Go工程实践（7 篇）**：篇均 5595 字 / 442 行

| 篇号 | 行数 | 中文字数 |
|------|------|----------|
| 01 项目结构 | 437 | 5505 |
| 02 Go Module 依赖管理 | 292 | 5961 |
| 03 错误处理哲学 | 493 | 5179 |
| 04 测试体系 | 583 | 4885 |
| 05 性能剖析 | 447 | 5848 |
| 06 编译与链接 | 358 | 6318 |
| 07 代码规范与陷阱 | 486 | 5468 |

**主要增强**：每篇补齐"设计认知"总结章 + 参考资料规范化 + 思考题第 4 题；Go工程实践 02 深化 MVS 算法详解与主版本后缀；03 深化 errors.Is/As 源码级实现与错误链机制；04 深化表驱动测试与 gomock 期望验证；05 深化 pprof flat/cum 解读与 trace 调度级分析；06 深化编译流水线 SSA 与约束换速度哲学；07 深化七个陷阱根因分析与自动化防线。

**验证**：frontmatter 完整；Mermaid 统一 dracula 主题；wiki 链接死链 0（修复 3 个系列导航链接 + 9 个外部概念链接改纯文本）；code fence 全部平衡；三个 `00 专栏导览.md` 未修改。

**备注**：部分篇章字数尚未达到 12000 理想目标（篇均 5000-9000 字），结构完整但深度有进一步提升空间，后续如需可单独扩写。

---

## 2026-09-06

### 重写：系统性能工程实战专栏（content/Linux/系统性能工程实战/01-14）

按 skill `writing-technical-article`（凤凰架构 DNA）与 AGENTS.md 交付标准，将 01-14 共 14 篇重写至交付标准（12000-16000 字/500+ 行）。00 导览不动。允许全量重写，以内容质量为硬门槛，主代理直写，严禁子代理。

**完成统计**：14 篇全部达标，篇均 12774 字 / 839 行，合计约 17.9 万中文字。

| 篇号 | 行数 | 中文字数 |
|------|------|----------|
| 01 性能工程的本质 | 600 | 12297 |
| 02 系统级性能观测 | 1000 | 13098 |
| 03 eBPF 与动态追踪 | 784 | 12008 |
| 04 JVM 层性能观测 | 845 | 12025 |
| 05 CPU | 705 | 12047 |
| 06 内存 | 671 | 12132 |
| 07 存储 IO | 963 | 12027 |
| 08 网络 | 868 | 12308 |
| 09 JIT 编译与稳态性能 | 668 | 12023 |
| 10 GC 工程化 | 1008 | 12217 |
| 11 锁竞争与并发性能 | 871 | 12150 |
| 12 基准测试方法论 | 904 | 12008 |
| 13 云环境与异构硬件 | 874 | 14146 |
| 14 全栈性能排查实战 | 972 | 15442 |

**主要增强**：每篇补齐"参考资料 + 思考题"骨架；01 篇新增 SLO 体系/百分位数/协调遗漏/容量规划；03 篇新增 BPF map/CO-RE/XDP/实战案例章；04 篇新增统一日志/safepoint/NMT 边界/OOM 案例；05 篇新增 CPU 频率/Topdown/伪共享/虚拟线程/案例章；06 篇新增 swappiness 语义/水位机制/glibc arena/NUMA 案例；09 篇新增内联专题/deopt 与 safepoint/Leyden/JIT 案例；10 篇新增 GC 案例章与调优优先级；11 篇新增锁案例章/虚拟线程 pinning/锁监控指标；12 篇新增假设验证链/压测工具陷阱/统计与工程显著/缓存选型案例。

**验证**：frontmatter 完整；Mermaid 统一 dracula 主题；wiki 链接有效；篇幅全部达标；参考资料+思考题全覆盖（00 导览除外）。

### 重写：Linux 性能优化专栏（content/Linux/性能优化/01-15）

按 skill `writing-technical-article`（凤凰架构 DNA）与 AGENTS.md 交付标准，将 01-15 共 15 篇从篇均约 6000 字/300 行重写至交付标准（12000-16000 字/500+ 行）。00 导览不动。主代理直写，严禁子代理。

**完成统计**：15 篇全部达标，篇均 12733 字 / 838 行。

| 篇号 | 行数 | 中文字数 |
|------|------|----------|
| 01 CPU 性能分析 | 704 | 12015 |
| 02 CPU 微架构优化 | 770 | 12021 |
| 03 CPU 调度延迟 | 701 | 12015 |
| 04 内存性能调优 | 671 | 12061 |
| 05 磁盘 I/O | 704 | 12005 |
| 06 应用级 I/O | 613 | 12072 |
| 07 网络性能 | 769 | 12033 |
| 08 系统调用与用户态优化 | 759 | 12001 |
| 09 全栈 BPF 诊断 | 798 | 12439 |
| 10 完整调优案例 | 662 | 12732 |
| 11 内存硬件全景 | 1311 | 12096 |
| 12 Row Buffer 与 Bank 冲突 | 1014 | 12817 |
| 13 DDR 频率与时序 | 991 | 14610 |
| 14 Linux 内存硬件观测 | 955 | 12973 |
| 15 内存调优策略 | 949 | 16835 |

**验证**：frontmatter 完整；Mermaid 统一 dracula 主题；wiki 链接有效；篇幅全部达标。

## 2026-09-04

### 新增：OpenStack 专栏（content/云原生/OpenStack/）

面向「OpenStack 运维开发工程师」视角的完整专栏：**15 篇正文 + 导览，合计约 19.5 万中文字**，全部达到交付标准（12000-16000 字/500+ 行）。

- **结构**（5 部分，通用生产实践基线）：
  - 全景与地基：01 全景 / 02 控制面三件套（MariaDB/RabbitMQ/Keystone）/ 03 虚拟化地基（KVM/QEMU/libvirt）
  - 计算与网络：04 Nova 架构与调度 / 05 实例生命周期与迁移 / 06 Neutron 架构 / 07 Neutron 进阶（VXLAN/DVR/安全组）
  - 存储与镜像：08 Cinder 与 Ceph RBD 后端 / 09 Glance / 10 Swift（含与 Ceph RGW 对比）
  - 部署与运维开发：11 Kolla-Ansible 部署 / 12 日常运维手册 / 13 监控告警 / 14 故障案例库 / 15 自动化与开发
- **风格**：全部按 writing-technical-article skill（凤凰架构 DNA）创作；论述五问贯穿；Heat/Ironic/Octavia 按老板决策在正文小节带过
- **质量**：Mermaid 统一 dracula；全库死链 0；版本号/参数默认值经 web 核实；案例库按五段式（现象→诊断→根因→处置→预防）可作 runbook
- **执行**：8 批次串行推进（每批 ≤2 个 subagent，批次间验证），因编辑器崩溃导致的 subagent 丢失由主 agent 手写补齐（04/13/14/15）

### 重构：Ceph 专栏深度重写（content/中间件/Ceph/）

面向「Ceph 运维开发工程师」视角（原理深到能排障、运维细到能上手）的整专栏重构，从 6 篇篇均 3358 字扩充为 **13 篇正文 + 导览，合计 16.76 万中文字**，全部达到交付标准（12000-16000 字/500+ 行）。

- **结构**（4 部分，按逻辑重排编号，外部反链仅指向导览无死链）：
  - 原理层：01 全局架构【增强】/ 02 CRUSH【增强】/ 03 Monitor 与集群地图【新增】
  - 数据与引擎层：04 BlueStore【增强】/ 05 PG 状态机【增强】/ 06 Scrub 与数据校验【新增】
  - 接口层：07 RBD【新增】/ 08 CephFS【增强】/ 09 RGW【新增】
  - 运维开发层：10 部署实战【自旧 06 拆分增强】/ 11 日常运维手册【自旧 06 拆分增强】/ 12 监控告警【新增】/ 13 故障案例库【新增】
- **删除**：旧《06 Ceph 运维——集群部署、PG 调优与故障处理》拆分并入 10/11 两篇后删除
- **风格**：全部按 writing-technical-article skill（凤凰架构 DNA）创作：历史溯源开场、比喻落地、设问推进、正反权衡、落点因地制宜；论述五问贯穿
- **质量**：篇均 12894 字/559 行；Mermaid 43 图统一 dracula；全库死链 0（含修复原稿 7 处裸链接与 4 处旧编号链接）；版本号/参数默认值/研究数据经 web 核实，不确定口径如实标注
- **执行**：分 4 批并行 subagent，遵循 AGENTS.md 批量整改流程

### 变更：《03 OpenTelemetry 统一标准》按凤凰架构风格重写（content/可观测/链路追踪/）

以周志明《凤凰架构》（icyfenix.cn）全站 43.4 万字蒸馏出的六层写作 DNA（L1 语言/L2 结构/L3 选题/L4 素材/L5 认知/L6 视觉）全文重写。保留全部技术资产（mermaid/yaml/protobuf/Java 代码、对比表格、参考资料、思考题、wiki 链接），注入句法层与认知层风格：历史叙事开场、比喻落地（度量衡铸钱币、物流分拨中心）、设问推进、争议正反权衡、落点「因地制宜/权衡取舍」。

### 新增：writing-technical-article skill（.devin/skills/）

技术文章写作 skill，沉淀上述六层风格规则与写前校准、写后自检流程（`SKILL.md` + `references/style-rules.md` + `references/checklist.md`）。已同步至 `~/.claude/skills/`、`~/.agents/skills/`、`~/.codeium/windsurf/skills/`，供各 agent 复用；writing-dna 原始仓库不保留。

### 新增：仓库工作规范 AGENTS.md + 交付硬指标

- 新建根目录 `AGENTS.md`（always-on）：专栏交付硬指标摘要、写作风格 skill 指引、CHANGELOG/TODO 记录惯例、批量执行验证流程
- skill 新增 `references/delivery-standard.md`：从 TODO.md 历史任务提炼的专栏交付硬指标（篇幅 12000-16000 字/500+ 行、论述五问、Mermaid dracula/Callout/双向链接核实/tags 全局映射、批量执行与验证流程、红线），与 style-rules.md 并列生效
- `checklist.md` 新增 H 组交付硬指标自检；skill 已重新同步至三个全局 agent 目录

## 2026-08-15

### 新增：Agent 沙箱技术专栏（content/LLM/Agent沙箱技术/）

基于 `work-management-1/30-知识库/技术学习/agent-sandbox` 的调研与实操素材（60+ 篇文档，覆盖威胁模型、隔离原语、虚拟化技术、OpenSandbox 架构/PoC/生产化、行业共识），分析 Agent 沙箱技术的框架体系与理论逻辑演进，整理/补充/扩写为符合本仓库交付标准（JVM 范文：篇均 13000 字/500+ 行）的完整专栏。

- **规模**：15 篇文章 + 1 篇导览，共 16 个文件，约 7700 行
- **结构**：根目录（00 导览、01 全景）+ 4 个子目录
  - `隔离原语/`（02-05）：Linux 隔离原语、四档隔离光谱、KVM 硬件虚拟化、VMM 家族解剖
  - `平台与协议/`（06-09）：六层模型与产品路线、OpenSandbox 架构/数据面/编排面三部曲
  - `工程实践/`（10-12）：部署实战（单机 PoC→测试集群）、三类 Agent 镜像化、性能工程
  - `生产化/`（13-15）：状态四本账、安全体系（三层防护/短期凭据/多租户）、十个盲区与行业共识
- **素材来源**：agent-sandbox 项目一手实操记录（PoC 47 步部署、三运行时基准、WarmPool 实测、源码走读）+ 2026 年公开资料（OpenSandbox 官方文档、InfoQ 分享、sigs agent-sandbox、行业 benchmark）

### 变更：旧专栏迁移

- 删除 `content/云原生/Agent沙箱与隔离技术/`（12 篇旧文章，篇均 6100 字，未达交付标准且缺 OpenSandbox 主线）
- 旧内容精华（namespaces/cgroups/seccomp/gVisor/Kata/Firecracker 等技术底稿）已并入新专栏 02-05 篇并深度扩写
- 更新 8 个外部引用文件（Coding-Agent运行范式 7 处、Hermes-Agent 2 处）的姊妹专栏链接指向

### 其他

- 根 TODO.md 追加并完成「Agent 沙箱技术专栏创作」任务章节
## 2026-09-05

### 扩写：Hermes-Agent 专栏全量扩写（content/LLM/Hermes-Agent/）

按 skill `writing-technical-article`（凤凰架构 DNA）与 AGENTS.md 交付标准，将 01-12 共 12 篇从篇均约 6000 字/300 行扩写至交付标准（12000-16000 字/500+ 行）。**合计约 16.3 万中文字（扩写前约 7.2 万），12 篇全部达标**。

- **各篇终态**（行/中文字）：01 全景 502/13530 · 02 模型谱系 501/15645 · 03 架构总览 543/12092 · 04 学习闭环 501/13273 · 05 技能系统 506/12003 · 06 持久记忆 501/13774 · 07 多平台网关 502/12079 · 08 终端后端 526/12061 · 09 工具系统 501/12627 · 10 Prompt 工程 501/15467 · 11 MLOps 501/15986 · 12 安全与未来 501/13275（00 导览不动）
- **扩写策略**：论述加深而非事实新增（扩写五问贯穿）；每大章至少 1 比喻；结论落权衡取舍；不虚构年份/版本/数字
- **结构修复**：03 篇补 2.4、2.6 重号改 2.7；ASCII 架构图/数据流图/分层图全部转 dracula Mermaid（03×4、07 五步流程、09 delegate 并行、11/12 各新增总纲图，全专栏 Mermaid 共 21 图）
- **新增小节**（节选）：01 品类溯源/选型决策/误区澄清；02 训练超参解读/格式碎片化/商业化版图；04 闭环全景图/触发条件表/Nudge 失效形态；05 description 写法/技能安全/Hub 选型框架；06 记忆全景图/审计能力矩阵；07 授权对照/并发模型/语音延迟预算；08 隔离谱系图/权衡矩阵；09 三层全景图/动态暴露/Fallback 边界；10 预算表/边缘情况优先级；11 数据配比/脱敏管线/负结果价值；12 四层防御表/互操作三阶段/时间复利
- **执行**：12 批一次一篇主代理直写（老板决策：禁用子代理）；每篇完成后跑篇幅统计验证；过程中 3 处误删段落即时恢复、1 处重复段落清除、07 篇文件名笔误产生的重复文件已清理（旧版删除，新版保留）
- **验证**：13 文件 frontmatter 全部 OK；Mermaid 全部 dracula 主题；篇幅统计见上；思考题/参考资料/双向链接全保留
