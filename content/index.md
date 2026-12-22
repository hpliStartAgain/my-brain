---
title: 汀的知识碎片
---

<div class="homepage-header">
  <h1>李浩鹏（汀）</h1>
  <p>基础设施研发 / SRE，现居北京。关注云原生沙箱运行时、分布式存储与计算集群、可观测体系与系统级性能工程。</p>
  <ul class="homepage-links">
    <li><a href="https://github.com/hpliStartAgain" rel="noopener">GitHub</a></li>
    <li><a href="/index.xml">RSS 订阅</a></li>
    <li><a href="/tags">全部标签</a></li>
  </ul>
</div>

这里是我梳理系统认知与工程实践的数字花园。

我不是一个天生自律的苦行僧，骨子里甚至容易焦虑和眼高手低。从河南县城到郑州大学，从上海的金融核心系统压测与组件研发，再到北上接手大数据与 Agent 基础设施，支撑我一路敲代码与钻研的，往往不是宏大的职业叙事，而是从小就有的、对「事物底层究竟如何运转」的原始好奇。

大学时我习惯写「年记」来睹文思往；而在复杂的工程系统里，把知识骨架完整写下来，是我对抗信息过载与思维浮躁最踏实的方式。这里的专栏不搬运零散的速成笔记，也不做居高临下的布道，只记录我真正拆解过、在生产中踩坑验证过，或深入源码搞清楚的硬核机理——从 Linux 内核子系统与并发模型，到分布式协议、大数据引擎与现代沙箱隔离。

左侧导航按知识领域折叠，左上角可全文检索（快捷键 `Ctrl/⌘ + K`），页面底部有最近更新与随机碎片。主要专栏概览如下：

---

<div class="knowledge-section">
<h2>知识领域</h2>

<div class="knowledge-grid">

<div class="knowledge-card">
<h3>操作系统与底层原理</h3>
<div class="card-desc">内核机制与系统级性能工程</div>

- [[Linux/00 Linux 全景导览|Linux 全景导览]]
- [[Linux/进程与调度/00 专栏导览|进程与调度 · 11 篇]]
- [[Linux/内存管理/00 专栏导览|内存管理 · 9 篇]]
- [[Linux/文件系统与存储/00 专栏导览|文件系统与存储 · 10 篇]]
- [[Linux/网络协议栈与套接字/00 专栏导览|网络协议栈与套接字 · 9 篇]]
- [[Linux/网络转发与虚拟网络/00 专栏导览|网络转发与虚拟网络 · 13 篇]]
- [[Linux/性能工程/00 专栏导览|性能工程 · 12 篇]]
- [[Linux/KVM虚拟化与沙箱/00 专栏导览|KVM 虚拟化与沙箱 · 7 篇]]

</div>

<div class="knowledge-card">
<h3>编程语言与并发原理</h3>
<div class="card-desc">底层运行时机制与高并发工程实践</div>

- [[Golang/Go并发编程/00 专栏导览|Go GMP 调度与 Channel]]
- [[Golang/Go语言核心/00 专栏导览|Go 语言核心 · 数据语义与控制流]]
- [[Golang/Go运行时进阶与底层机制/00 专栏导览|Go 运行时 · 分配器与 GC]]
- [[Java/JVM/00 专栏导览|JVM 内存模型与 GC 算法]]
- [[Java/并发编程/00 专栏导览|JMM 与 AQS 并发锁原理]]
- [[数据结构与算法/排序与查找/00 专栏导览|数据结构与算法专栏]]

</div>

<div class="knowledge-card">
<h3>中间件与存储引擎</h3>
<div class="card-desc">数据存储、复制与高可用架构核心</div>

- [[中间件/MySQL/00 领域总导览|MySQL 领域总导览]]
- [[中间件/MySQL/MySQL架构与底层原理/00 专栏导览|MySQL InnoDB 与 MVCC]]
- [[中间件/Redis/Redis设计与实现/00 专栏导览|Redis 数据结构与 Cluster]]
- [[中间件/Kafka/00 专栏导览|Kafka 分区机制与副本协议]]
- [[中间件/ETCD/00 专栏导览|etcd 账本与控制面]]
- [[中间件/Ceph/00 专栏导览|Ceph 分布式存储引擎]]
- [[中间件/Clickhouse/00 专栏导览|ClickHouse 列式存储引擎]]
- [[中间件/Elasticsearch/00 专栏导览|Elasticsearch 倒排索引与集群]]
- [[中间件/Zookeeper/00 专栏导览|ZooKeeper 一致性与集群协调]]

</div>

<div class="knowledge-card">
<h3>分布式架构与大数据</h3>
<div class="card-desc">计算引擎、数据湖与分布式理论</div>

- [[分布式架构/00 分布式架构全景导览|分布式架构全景导览]]
- [[分布式架构/分布式系统原理与协议/00 专栏导览|Paxos、Raft 与一致性模型]]
- [[分布式架构/数据密集型系统架构实战/00 专栏导览|数据密集型系统架构实战 · 15 篇]]
- [[分布式架构/分布式事务/00 专栏导览|分布式事务：2PC、TCC、Saga 与 Seata]]
- [[分布式架构/分布式锁/00 专栏导览|分布式锁：Redis、ZooKeeper、数据库与 Fencing Token]]
- [[大数据/Spark/00 领域总导览|Spark 领域总导览]]
- [[大数据/Spark/Spark-RDD核心原理解析/00 专栏导览|Spark 核心原理与调优]]
- [[大数据/Flink/Flink原理深度解析与性能优化/00 专栏导览|Flink 状态管理与计算框架]]
- [[大数据/Hadoop/HDFS/00 专栏导览|HDFS NameNode 与数据节点]]
- [[大数据/Hadoop/Yarn/00 专栏导览|YARN 资源调度与容错]]
- [[大数据/HBase/00 专栏导览|HBase 分布式存储与调优]]
- [[大数据/数据湖/Iceberg/00 专栏导览|数据湖：Iceberg / Hudi / Paimon]]

</div>

<div class="knowledge-card">
<h3>云原生与容器编排</h3>
<div class="card-desc">容器底座、K8s 核心、服务网格与 AI 算力</div>

- [[云原生/00 云原生全景导览|云原生全景导览 · 9 专栏]]
- [[云原生/容器运行时与镜像原理/00 专栏导览|容器运行时与镜像原理 · 6 篇]]
- [[云原生/Kubernetes核心原理与架构/00 专栏导览|Kubernetes 核心原理与架构 · 20 篇]]
- [[云原生/Operator与控制面扩展/00 专栏导览|Operator 与控制面扩展 · 6 篇]]
- [[云原生/服务网格/00 专栏导览|Istio 服务网格与 Ambient · 7 篇]]
- [[云原生/平台工程与IaC/00 专栏导览|平台工程与 IaC · 6 篇]]
- [[云原生/AI算力集群工程/00 专栏导览|AI 算力集群工程 · 10 篇]]
- [[云原生/RDMA与高性能网络/00 专栏导览|RDMA 与高性能网络 · 7 篇]]
- [[云原生/OpenStack/00 专栏导览|OpenStack 开源云操作系统 · 12 篇]]
- [[云原生/云网络数据面与故障定位/00 专栏导览|云网络数据面与故障定位 · 7 篇]]

</div>

<div class="knowledge-card">
<h3>可观测性与 SRE</h3>
<div class="card-desc">监控、追踪、剖析与生产故障复盘</div>

- [[SRE/00 可观测性全景导览|可观测性全景导览]]
- [[SRE/指标/00 专栏导览|指标与 VictoriaMetrics]]
- [[SRE/日志/00 专栏导览|日志与 Grafana Loki]]
- [[SRE/链路追踪/00 专栏导览|链路追踪与 SkyWalking]]
- [[SRE/Profiler/00 专栏导览|持续性能剖析与 eBPF]]
- [[SRE/AIOps与可观测性实战/00 专栏导览|AIOps 与可观测性实战]]
- [[SRE/CVM集群可靠性工程/00 专栏导览|CVM 集群可靠性工程 · 8 篇]]
- [[SRE/故障排查与复盘/00 故障排查索引|故障排查与复盘索引]]
- [[SRE/大数据集群AIOps实践/00 专栏导览：大数据集群 SRE 的 AiOps 工程实践|AiOps 工程实践 · 大数据集群 SRE]]

</div>

<div class="knowledge-card">
<h3>LLM 与 AI 工程</h3>
<div class="card-desc">大模型原理、Agent 技术、沙箱隔离与 Hermes</div>

- [[LLM/Agent技术/00 专栏导览|Agent 技术 · 运行范式/应用开发/Coding Agent]]
- [[LLM/Agent沙箱技术/00 专栏导览|Agent 沙箱技术 · 隔离与安全]]
- [[LLM/LLM原理/00 专栏导览|大模型原理与架构]]
- [[LLM/Hermes-Agent/00 专栏导览|Hermes-Agent]]

</div>

<div class="knowledge-card">
<h3>译书与精读</h3>
<div class="card-desc">英文技术书翻译、结构化精读与主题检索</div>

- [[译书/00 译书索引|译书书架总览]]
- [[译书/Linux/性能之巅/00 专览导读|Systems Performance / 性能之巅]]
- [[译书/Java/JVM-Performance-Engineering/_index|JVM Performance Engineering]]
- [[译书/云原生/Mastering-Kubernetes/_index|Mastering Kubernetes]]
- [[译书/分布式/Designing Data-Intensive Applications, 2nd Edition/1 数据系统架构中的权衡|Designing Data-Intensive Applications]]
- [[译书/分布式/Software Architecture - The Hard Parts/00 专栏导览|Software Architecture: The Hard Parts]]
- [[译书/SRE/97 Things Every SRE Should Know/00 前言|97 Things Every SRE Should Know]]
- [[译书/SRE/High Performance SRE Automation/00 专览导读|High Performance SRE Automation]]

</div>

</div>
</div>

---

## 怎么逛

这个知识库没有严格的阅读顺序，但如果你刚进来不知道从哪开始，可以试试这几条路线：

- **想看底层**：从 [[Linux/00 Linux 全景导览|Linux 全景导览]] 入手，顺着进程与调度 → 内存管理 → 文件系统与存储 → 网络协议栈与套接字 → 网络转发与虚拟网络往下走，最后用 [[Linux/性能工程/00 专栏导览|性能工程]] 与 [[Linux/KVM虚拟化与沙箱/00 专栏导览|KVM 虚拟化与沙箱]] 把它们串起来
- **想看分布式**：先读 [[分布式架构/分布式系统原理与协议/00 专栏导览|分布式系统原理与协议]] 打底，再进 [[分布式架构/数据密集型系统架构实战/00 专栏导览|数据密集型系统架构实战]] 看工程权衡
- **想看 K8s**：直接从 [[云原生/Kubernetes核心原理与架构/00 专栏导览|Kubernetes 核心原理与架构]] 的第一篇开始，20 篇按从设计哲学、API Server 与状态机制到核心负载、存储、网络与节点治理的顺序铺开
- 想看 AI 与 Agent：从 [[LLM/Agent沙箱技术/00 专栏导览|Agent 沙箱技术]] 入手了解现代代码执行环境的隔离与安全方案，再看 [[SRE/大数据集群AIOps实践/00 专栏导览：大数据集群 SRE 的 AiOps 工程实践|AiOps 工程实践]]
- **想看事故复盘**：去 [[SRE/故障排查与复盘/00 故障排查索引|故障排查索引]]，三个真实生产事故的完整复盘都在那
- **随便逛**：页面底部的「随机碎片」点一下「换一批」，碰上什么看什么
