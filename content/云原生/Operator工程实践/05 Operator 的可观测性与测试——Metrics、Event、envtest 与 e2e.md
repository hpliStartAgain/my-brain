---
title: "Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e"
date: 2026-12-01
tags: [Kubernetes, 云原生, 可观测性, SRE]
keywords: [controller-runtime, 指标基数, EventAggregator, envtest, Eventually, workqueue, 测试金字塔, Condition, logr]
aliases: []
---

# 05 Operator 的可观测性与测试——Metrics、Event、envtest 与 e2e

**摘要：**

一个 Operator 上线三个月之后，团队最难回答的问题通常不是"功能对不对"，而是"它现在还在干活吗、为什么这个 CR 一直没有就绪"。控制器没有请求入口，没有 QPS 曲线，它的输入是集群状态，它的失败经常表现为"什么都没发生"：没有异常栈，没有 5xx，只是某个对象的状态停在半路，从属资源没有创建出来。这类故障在按服务观测的仪表盘上几乎是隐形的。

本文回答两个问题：控制器该向外暴露什么，以及在只有本机进程的前提下怎么把它的真实行为测出来。前一半按四种输出展开：指标回答系统整体的收敛能力，给出四类必须有指标的清单、controller-runtime 的开箱清单与基数判据；Event 回答"刚才发生了什么"，讲清聚合与限流机制如何使它天生不可靠；日志回答"为什么"，给级别判据与量级预算；Condition 回答"这个对象现在处于什么状态"。后一半按三层测试展开：纯函数单测、起真实 API Server 与 etcd 的 envtest、真集群 e2e，重点讲 envtest 的二进制准备、生命周期、四步模板、`Eventually` 的正确写法，以及它测不了的三个东西的替代方案。文末给七类必须覆盖的场景清单与三个反例。

---

> [!info] 本篇边界
> 本篇只讲 Operator 自身作为服务的可观测与测试，不讲 Operator 模式是什么。CRD 与 Operator 的基本概念见 [[云原生/Kubernetes/Kubernetes架构深度剖析/12 CRD 与 Operator 模式：自定义控制器与扩展 K8s|CRD 与 Operator 模式]] 与 [[云原生/Kubernetes/kubernetes控制器和调度器/06 Operator 模式与自定义控制器|Operator 模式]]；Manager、Cache、Client 三个抽象的真实行为见 [[云原生/Operator工程实践/01 controller-runtime 深入——Manager、Cache 与 Client|controller-runtime 深入]]；幂等设计与 Condition 写法见 [[云原生/Operator工程实践/02 Reconcile 的幂等设计——状态机、条件与终态|幂等设计]]，finalizer 回收见 [[云原生/Operator工程实践/03 Finalizer 与 OwnerReference——级联删除与资源回收|Finalizer 与 OwnerReference]]，多版本转换见 [[云原生/Operator工程实践/04 CRD 多版本与 Conversion Webhook|CRD 多版本]]。指标数据模型与 PromQL 语法走 [[SRE/指标/00 专栏导览|指标工程]]，日志管道与采集走 [[SRE/日志/00 专栏导览|日志工程]]，跨进程链路走 [[SRE/链路追踪/03 OpenTelemetry 统一标准|OpenTelemetry]]。

---

## 第 1 章 观测对象为什么不是"一个服务"

几乎所有团队都给 Operator 配了探针、接了 Prometheus、上了重启告警，然后在故障复盘时仍然说不清"它从什么时候开始不干活的"。探针只能回答进程是否接受 TCP 连接，重启告警只能回答进程是否崩溃，而这两件事与"控制器是否在把集群推向期望状态"之间没有必然联系。

问题的根子在抽象的错位上。普通服务的输入是一条请求，输出是一条响应，失败会被请求方立刻感知，所以观测的对象天然是"请求链路"：QPS、延迟、错误码。控制器的输入是"某个资源此刻的样子"，输出是"世界被改成什么样"，中间没有请求方，也没有等待响应的调用者。它做错了没人知道，它干脆不做也没人知道——除非有人主动去看对象的状态。

### 1.1 失败的主要形态是"没做"

把控制器当成一个函数看，它的签名近似于"集群状态进，集群状态出"，而且这个函数会被反复调用，直到出与入一致为止。这个形态决定了三处与普通服务不同的失败特征。

第一处是错误不落在调用链上。HTTP 服务返回 500，调用方立刻拿到信号；控制器返回 error，唯一的后果是这个 key 被塞回队列稍后再试。错误消失在框架内部，只有日志、事件或指标把它显式抛出来，外界才知道发生过。写不写下来，决定控制器能否被运维。

第二处是"没做"与"做错"无法从外部区分。CR 里写了副本数 3，实际只有 1 个从属对象，可能是控制器根本没有被触发，可能是触发后提前返回了，可能是创建失败被重试中，也可能是创建成功但状态没回写。四种原因在对象层面留下的痕迹几乎一样：从属对象数量不对。要把它们分开，只能依靠框架层的计数（这一轮到底有没有被调用）与状态层的语义（条件字段为什么还是 Unknown）。

第三处是失败会自我放大。普通服务的错误率高了会触发限流或熔断，把压力卸掉；控制器没有这条退路，一个返回 error 的对象会被无限重试，重试又意味着重新读缓存、重新计算、重新写状态，直到指数退避把频率压下来。如果一个错误来自某个全局依赖（譬如下游 API 挂了），那么所有对象会同时进入重试，集群里出现的是成千上万个 key 在队列里打转，而这个现象在业务指标上完全看不到。

这三处特征合起来给出一个判断：Operator 的健康度在于**收敛能力**，不在于进程是否活着。收敛能力由三问构成——每轮 Reconcile 有没有在跑、跑得多快、跑完后世界是否更接近期望。后面的四类输出都是为回答这三问服务的。

### 1.2 四种输出，四种消费者

控制器对外能说话的地方一共四处，它们不是同一种东西的不同写法，而是面向不同消费者的**不同契约**。

指标（Metrics）是给机器看的聚合数字，连续、可累加、可跨副本求和，天然适合告警与容量规划。事件（Event）是给值班人看的离散记录，出现在 `kubectl describe` 的末尾，回答"刚才发生了什么"，生命周期只有一小时。日志（Log）是给写代码的人看的细节，回答"当时为什么走了这个分支"。条件（Condition）写在对象的 status 里，是给上层系统与 `kubectl get -o yaml` 看的持续状态，回答"这个对象现在卡在哪一步"。

四者的取舍可以概括成一句话：指标回答"整体怎么样"，事件回答"刚才发生了什么"，日志回答"为什么"，条件回答"这个对象现在怎么样"。混用就会出现几类反模式——用事件做告警、用日志表达状态、用指标承载对象身份。

下图给出四类输出与四类消费者的对应关系，这也是后文分章的骨架。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    R["Reconcile 一轮执行"] --> M["指标<br/>聚合数字"]
    R --> E["事件<br/>离散记录"]
    R --> L["日志<br/>技术细节"]
    R --> C["Condition<br/>status 字段"]
    M --> A["告警系统<br/>SLO 与容量"]
    E --> H["值班人<br/>kubectl describe"]
    L --> D["开发者<br/>集中式日志"]
    C --> U["上层控制器与<br/>运维脚本"]
    A --> Q["回答：整体收敛能力是否正常"]
    H --> Q2["回答：刚才哪个动作失败了"]
    D --> Q3["回答：为什么走这个分支"]
    U --> Q4["回答：这个对象卡在哪"]
```

### 1.3 症状到证据的顺序

观测体系好不好用，最终体现在排障时第一眼该看哪里。下面这张表是笔者在几个 Operator 项目里收敛出来的入口，顺序就是信息：先看聚合层有没有异常，再看队列层有没有积压，最后才下到对象层。

| 症状 | 第一处证据 | 第二处证据 | 通常的结论方向 |
| :--- | :--- | :--- | :--- |
| 整体变慢，业务侧感知到资源创建延迟 | `controller_runtime_reconcile_time_seconds` 的 P99 | `workqueue_queue_duration_seconds` | 单轮变慢还是排队变长，两者处置完全不同 |
| 某类 CR 长时间不就绪 | `workqueue_depth` 与 `workqueue_retries_total` | 该对象的 Condition 与事件 | 队列在动说明控制器在重试，问题在下游依赖 |
| 控制器像"死了"但进程正常 | `workqueue_adds_total` 的增速 | `controller_runtime_reconcile_total` 的增速 | 两者都停说明 watch 断了或 leader 丢了 |
| 大量对象同时异常 | `controller_runtime_reconcile_errors_total` 的错误率 | 日志里第一条错误的原因 | 通常是共享依赖故障，不是单个对象的问题 |
| 内存持续上涨 | `go_memstats_*` 与 `process_resident_memory_bytes` | 日志中的大对象打印、事件堆积 | 缓存失控或日志把整个对象打出来 |
| 反复重启 | `process_start_time_seconds` 与容器重启计数 | 上一次退出前的日志尾部 | panic 未恢复或 OOM，与观测配置无关 |

这张表有一个隐含前提：上面这些指标名必须真的被采集到。控制器默认的指标端口与采集路径，是下一章要说的第一件事。

---

## 第 2 章 指标：四类必须有

`controller-runtime` 很早就把指标做成了默认行为，只要用 `manager.Manager` 起控制器，Prometheus 格式的 `/metrics` 就已经在跑了。这带来一个副作用：很多团队看到指标端点有输出，就认为"指标这件事做完了"，直到第一次真正排障才发现，输出里全是框架层的通用数字，唯独缺少回答业务问题的那几个。

一个能上生产的 Operator，指标至少要有四类。第一类是 Reconcile 的成功、失败与耗时，它决定"控制器有没有在正常工作"；第二类是队列深度与重试，它决定"控制器处理得动吗"；第三类是受管对象数量，它决定"现在管着多大一摊"；第四类是业务语义指标，它决定"业务上现在有多少东西处于不该处于的状态"。前两类框架已经给了，后两类必须自己加。

### 2.1 Reconcile：成功、失败与耗时

框架对每一轮 Reconcile 都会打点，核心是三个指标：`controller_runtime_reconcile_total`（按 `controller` 与 `result` 两个标签计数）、`controller_runtime_reconcile_errors_total`（按 `controller` 计数）、`controller_runtime_reconcile_time_seconds`（按 `controller` 分桶的直方图）。这三个指标是整篇的地基，值得把它们的语义抠清楚。

`result` 标签的取值有四种，不是两种。`success` 表示 Reconcile 返回 `(Result{}, nil)`；`error` 表示返回了非 nil 的 error；`requeue` 表示返回了 `Requeue: true` 但没有错误；`requeue_after` 表示返回了 `RequeueAfter` 指定的延迟。这个区分很关键：如果只监控 `errors_total`，那些"主动要求稍后再试"的一轮会被当成成功，而它们往往正是系统尚未收敛的证据。一个常见的误判是把 `requeue_after` 的持续增长理解成正常轮询，实际上它更可能意味着某个外部资源还没有就绪，控制器正在一轮一轮地空转。

错误率用下面的式子比较稳妥，分母用全部结果而不是成功数：

```promql
# 错误率：错误计数器对总次数，避免 requeue 被算进成功
sum(rate(controller_runtime_reconcile_errors_total[5m])) by (controller)
  /
sum(rate(controller_runtime_reconcile_total[5m])) by (controller)
```

但错误率单独设阈值会漏掉一类事故：一千个对象里坏一个，错误率只有千分之一；全坏时接近 100%。两者严重性差了两个数量级，错误率却无法区分。所以告警要和**受影响对象数**配合，而这个数只能靠第 2.3 节的自建指标补上，四类指标因此缺一不可。

`controller_runtime_reconcile_time_seconds` 是直方图，当前版本的桶从 5 毫秒铺到 60 秒，跨度很大。用 `histogram_quantile` 算分位数是标准做法：

```promql
histogram_quantile(0.99,
  sum(rate(controller_runtime_reconcile_time_seconds_bucket[5m])) by (le, controller))
```

桶的上界停在 60 秒这件事需要记住：任何超过 60 秒的 Reconcile 都会落进最后那个 `+Inf` 桶，P99 在这种场景下会被系统性低估，而超过 60 秒的 Reconcile 恰恰是最该被看见的那些。遇到长耗时的怀疑，不要只盯分位数，去看 `controller_runtime_active_workers` 是否顶到了 `controller_runtime_max_concurrent_reconciles`，以及队列的 `workqueue_unfinished_work_seconds` 是否在持续累加，这两个数字更能说明"是不是被少数慢调用占满了 worker"。

同一组里还有几个容易忽略但信息量很高的指标。`controller_runtime_reconcile_panics_total` 记录被 recover 的 panic 次数，框架默认开启 panic 恢复，一次 panic 不会让进程退出，只会让这一轮失败并重试；不看这个数字，panic 会被误当成普通 error。`controller_runtime_terminal_reconcile_errors_total` 记录返回 `reconcile.TerminalError` 的次数，语义是"重试无意义、需要人介入"，应直接进告警。较新版本还有 `controller_runtime_reconcile_timeouts_total`，前提是给每轮 Reconcile 设了 `ReconciliationTimeout`——没设超时的控制器，这个指标是盲区。

`ReconciliationTimeout` 这个选项本身的取舍值得单说。设了它，一个卡在外部 API 调用上的 Reconcile 会在超时后被取消，worker 得以释放，代价是 Reconcile 必须正确处理 context 取消（不能吞掉 `ctx.Err()` 继续做写入），否则会出现"已经超时但仍在写"的竞态。不设它，一个没有超时的 HTTP 客户端就足以让整个控制器停摆，而且从指标上只能看到 `active_workers` 顶满，看不到原因。生产环境里笔者倾向于设，并把所有外部调用都用 `ctx` 派生。

### 2.2 队列：深度、延迟与重试

控制器的工作方式是 watch 触发入队、worker 出队执行，队列是控制器与真实世界之间的缓冲。队列层的指标来自 client-go 的 `workqueue`，由 `controller-runtime` 适配后暴露，名字都带 `workqueue_` 前缀，标签 `name` 的取值默认就是控制器名，具体标签集合以对应版本文档为准。

`workqueue_depth` 最常被误读。它统计队列里尚未被取走的 key，而队列会按 key 去重——同一对象在排队期间再次被触发不会增加深度。深度上升意味着大量不同对象在排队，深度不升却不代表没有积压。真正描述处理能力的是入队与出队速率之差：`workqueue_adds_total` 涨得比 `controller_runtime_reconcile_total` 快，说明生产快于消费。

`workqueue_queue_duration_seconds` 是从入队到被 worker 取走的等待时间。它与 `controller_runtime_reconcile_time_seconds` 的区别在于一个量"等"，一个量"做"。等待时间变长而处理时间不变，说明 worker 不够或者有慢调用占着 worker；两者同时变长，通常是下游依赖整体变慢。

`workqueue_work_duration_seconds` 与 `controller_runtime_reconcile_time_seconds` 的差值是**框架开销**：前者从 worker 拿到 key 开始计时，含构造请求、调用 Reconcile、处理返回值与打点；后者只包住 Reconcile 函数。差值变大说明开销吃在框架层，常见诱因是 Reconcile 里大量 client 写入导致状态补丁变多，或日志本身太重。

`workqueue_retries_total` 是重试次数，配合 `workqueue_adds_total` 一起看能识别出"少量坏对象反复重试"的形态：adds 的增速不高，retries 的增速很高，说明队列里始终是同一批 key 在打转。这正是第 1 章说的失败自我放大，也是后文日志量估算的主要来源。

`workqueue_unfinished_work_seconds` 与 `workqueue_longest_running_processor_seconds` 是判断卡死的两个直接证据：前者是全部 worker 上未完成工作的累计秒数，后者是单个 worker 本次处理已持续的时长。若后者单调上涨且超过任何正常 Reconcile 的量级，几乎可以断定有 worker 卡在没有超时的外部调用上——此时 `reconcile_total` 还在缓慢增长（其他 worker 在工作），`active_workers` 稳定贴上上限，是典型的"看起来在跑，实际少了一条腿"。

### 2.3 受管对象：两种实现与一个副本陷阱

框架不提供"当前管了多少对象"的指标，因为"管"的定义取决于业务：是某类 CR 的数量，还是所有从属资源的数量，还是按 namespace 分开的配额占用。这个指标必须自己做，而做法有两条路，代价不同。

第一条是在 Reconcile 里增减一个 Gauge，创建时加一、删除时减一。它便宜、实时，但会漂移：控制器重启后计数归零，删除路径上任何一次提前返回都会漏减，多副本部署时每个副本各算各的。第二条是注册一个自定义 Collector，在 Prometheus 抓取的瞬间从缓存里 `List` 一遍再返回当前数量，它准确，但每次抓取都要遍历并深拷贝对象，对象规模大时抓取本身会成为负担。

两条路的取舍可以用一张表说清。

| 做法 | 准确性 | 抓取开销 | 重启后的表现 | 适用规模 |
| :--- | :--- | :--- | :--- | :--- |
| Reconcile 里 inc/dec | 会漂移，依赖每条路径都正确 | 无额外开销 | 归零，需重新累计 | 小规模、对象生命周期简单 |
| 自定义 Collector 抓取时 List | 与缓存一致 | 每次抓取 O(n) 且深拷贝 | 天然正确 | 中等规模 |
| inc/dec 为主，定期全量校准 | 漂移在周期内自愈 | 周期内有一次性开销 | 一个周期后自愈 | 大规模，推荐 |

第三条是折中，也是笔者更倾向的做法：平时增减维护，另起一个低频校准循环（譬如每十分钟）全量 `List` 一次，把 Gauge 直接设成绝对值。漂移不累积，抓取开销被摊薄到周期之外。校准循环要能失败——缓存未同步时 `List` 返回空列表，此时必须跳过，否则仪表盘会周期性出现"对象全部消失"。

自定义 Collector 的骨架大致如下，关键在于它实现的是 `prometheus.Collector` 而不是往全局变量里塞值，因此每次抓取都重新计算：

```go
var managedObjectsDesc = prometheus.NewDesc(
	"myoperator_managed_objects",
	"Number of objects currently managed by this operator, by kind.",
	[]string{"kind"}, nil,
)

type managedObjectCollector struct {
	reader client.Reader
}

func (c *managedObjectCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- managedObjectsDesc
}

func (c *managedObjectCollector) Collect(ch chan<- prometheus.Metric) {
	// 抓取时才 List，读的是缓存而不是 API Server，否则会把抓取压力传给 apiserver
	var jobs myv1.GPUJobList
	if err := c.reader.List(context.Background(), &jobs); err != nil {
		// 采集失败不应让整个 /metrics 返回错误，跳过本次即可
		return
	}
	ch <- prometheus.MustNewConstMetric(managedObjectsDesc, prometheus.GaugeValue,
		float64(len(jobs.Items)), "GPUJob")
}

// 在 manager 启动前注册到 controller-runtime 的 registry
// metrics.Registry.MustRegister(&managedObjectCollector{reader: mgr.GetClient()})
```

多副本部署还有一个陷阱，比代码本身更值得注意。每个副本的缓存里都有全量对象，三个副本都暴露 `myoperator_managed_objects{kind="GPUJob"}`，`sum(...)` 就是三倍真实数量。解决办法不是除以副本数（滚动更新期间副本数会变），而是只让 leader 上报：在 Collector 里判断 `mgr.Elected()`，非 leader 不产出样本。代价是 leader 切换瞬间指标跳变，看板与告警要把这段抖动当正常。不接受这个代价的话，另一条路是改用 kube-state-metrics 这类从集群视角统计的组件。

### 2.4 业务语义指标：回答"多少东西不该处于这个状态"

前三类指标回答的是"控制器工作得怎么样"，第四类回答"业务上现在是什么状况"。这一类没有通用模板，但有几个值得遵循的形态。

按状态分布的数量。如果 CR 有 Phase，那么一个带 `phase` 标签的 Gauge 是最直接的业务视图：`myoperator_gpu_jobs{phase="Failed"}` 一旦不为零就该有人看。`phase` 的取值是枚举，基数可控，这正是它能作为标签的原因——第 2.6 节会展开这条边界。

按"异常持续时长"的数量。Phase 只能说明"现在是失败"，不能说明"失败了多久"。后者需要配合 Condition 的 `lastTransitionTime`，在周期任务里算出"处于失败状态超过 30 分钟的对象数"，作为 Gauge 暴露出来。这个数字比错误率更能反映用户痛苦程度，也更适合做告警的主指标。

按外部资源的实际数量。Operator 的价值往往在于把集群外的资源也管起来，譬如已经创建的 GPU 设备、已经分配的存储卷、已经注册的节点池。这些资源在 Kubernetes 里没有对象，kube-state-metrics 帮不上忙，只能由 Operator 自己统计。

按配额与容量。如果 Operator 承担了多租户配额分配，那么"已分配"与"可分配"两个数字是它的核心业务指标，甚至可以据此做扩缩容决策。

命名有一个坑：自定义指标要带自己的前缀，且前缀别太通用。`reconcile_count` 这种名字迟早冲突，规范是 `<operator 短名>_<子系统>_<指标名>`，并在 `Help` 里写清单位与维度。指标名与标签名都是**对外契约**，改动等于破坏看板，发布前要像 API 一样评审。

### 2.5 开箱即用与自建的边界

`controller-runtime` 到底给了什么，很多团队的认知是模糊的。下面这张表按"是否开箱"把指标分成三组，也是排查"为什么我的看板上没有这个数字"的第一份对照物。

| 指标 | 来源 | 是否开箱 | 标签与备注 |
| :--- | :--- | :--- | :--- |
| `controller_runtime_reconcile_total` | controller-runtime | 是 | `controller`、`result`（success/error/requeue/requeue_after） |
| `controller_runtime_reconcile_errors_total` | controller-runtime | 是 | `controller` |
| `controller_runtime_reconcile_time_seconds` | controller-runtime | 是 | 直方图，`controller`，桶上界到 60 秒 |
| `controller_runtime_terminal_reconcile_errors_total` | controller-runtime | 是 | 返回 `TerminalError` 时计数 |
| `controller_runtime_reconcile_panics_total` | controller-runtime | 是 | panic 被 recover 的次数 |
| `controller_runtime_active_workers` | controller-runtime | 是 | `controller`，与最大并发数配合看饱和度 |
| `controller_runtime_max_concurrent_reconciles` | controller-runtime | 是 | `controller`，来自 `MaxConcurrentReconciles` |
| `workqueue_depth`、`workqueue_adds_total` | client-go 适配 | 是 | `name` 默认等于控制器名 |
| `workqueue_queue_duration_seconds`、`workqueue_work_duration_seconds` | client-go 适配 | 是 | 等待时间与处理时间分开 |
| `workqueue_retries_total`、`workqueue_unfinished_work_seconds` | client-go 适配 | 是 | 重试与卡死判断 |
| `process_*`、`go_*` | client_golang | 是 | 进程与运行时，排查内存与 goroutine 泄漏必看 |
| 受管对象数量 | 自建 | 否 | 需自定义 Collector，注意多副本求和 |
| 业务语义（phase、异常时长、外部资源） | 自建 | 否 | 需自己定义前缀与标签 |

这张表还有一个隐含结论：需要自建的很少，而自建的恰恰最能回答业务问题。指标端点本身由 `metricsserver.Options` 配置，`BindAddress` 决定监听地址，`SecureServing` 控制是否走 HTTPS，`FilterProvider` 可挂认证授权过滤器。脚手架默认把端点放在 HTTPS 上并加认证，这是对的：指标含对象数量、队列长度这类能推断业务规模的信息，不该对集群内所有人开放。

### 2.6 基数爆炸：为什么 CR 名不能进标签

把 CR 名放进指标标签，是控制器开发者最容易犯、也最贵的错误。写法大约是这样：每处理完一个对象就 `gauge.WithLabelValues(req.Name).Set(...)`。本地十个对象一切正常，生产五万个对象时，抓取超时、内存暴涨，整个监控系统被拖跨。

机制并不复杂。一个指标加上一组标签，每个不同的标签组合就是一个**时间序列（series）**；series 的数量是所有标签取值数的乘积。CR 名的取值集合等于对象总数，于是 series 数随对象数线性增长；更麻烦的是对象删掉之后，`CounterVec` / `GaugeVec` 里的 series 不会自动消失，键还在，内存也就不还给进程。一轮创建与删除的风暴过后，指标系统里留下的是几十万个再也不会更新的死 series。

至于每个 series 具体占多少内存，取决于采集端实现与保留策略，以对应版本文档为准；但量级上的判断是明确的：series 数与对象数同阶时，任何监控后端都会吃力，而 Operator 恰好是集群里最容易造出高基数指标的一类程序，因为它天然按对象工作。

判断一个维度能不能进标签，可以按下面这张表逐条过。

| 判据 | 能进标签 | 不能进标签 |
| :--- | :--- | :--- |
| 取值域是否可枚举且有上界 | `result`、`phase`、`kind`、`reason` | CR 名、UID、resourceVersion |
| 是否需要按该维度聚合做告警 | 是，且聚合结果有意义 | 只有单对象查询才需要 |
| 取值数量级 | 个位到百位 | 与对象数同阶 |
| 生命周期 | 稳定，跨版本不变 | 每次创建都产生新值 |
| 能否从其他信号拿到 | 拿不到才考虑放标签 | 日志或 `kubectl describe` 已有 |

按这套判据，`controller`、`result`、`kind`、`phase`、`reason` 都是合格的维度；`error message` 是典型的反例——它是自由文本，取值集合无限大，同一类错误因为带着对象名或时间戳就会变成不同取值。正确做法是把错误归类成有限的 `reason` 枚举，把原文放进日志与事件。

`namespace` 要单独看。它看着像枚举，实际取决于租户规模：几十个时能进标签，用来做按租户的配额与计费视图；几千个时与 CR 名没有本质区别。判断依据是"是否有硬上界"，若集群允许自助创建 namespace，答案就是没有。

真正需要按对象定位的问题，本来就不该由指标回答。值班的人想知道"哪个对象卡住了"，正确路径是 `kubectl get` 加字段选择器、是事件、是日志里的结构化字段；指标只负责告诉他"有东西卡住了，大概多少个"。把这两件事分开，是指标设计里最重要的一条纪律，也是下一章事件与日志的分工起点。

下图把一个 Reconcile 的执行路径与打点位置画在一起，可以看到哪些指标是框架自动给的，哪些需要在业务分支里自己补。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["watch 事件触发"] --> B["workqueue 入队<br/>adds_total +1，depth +1"]
    B --> C["worker 取出<br/>queue_duration 结束，depth -1"]
    C --> D["Reconcile 开始<br/>active_workers +1"]
    D --> E{"分支判断"}
    E -->|"需要外部资源"| F["调用外部系统<br/>此处需自建耗时与失败指标"]
    E -->|"仅状态计算"| G["计算 Condition<br/>此处需自建业务指标"]
    F --> H{"返回结果"}
    G --> H
    H -->|"成功"| I["reconcile_total{result=success}"]
    H -->|"返回 error"| J["errors_total +1<br/>retries_total 稍后 +1"]
    H -->|"RequeueAfter"| K["reconcile_total{result=requeue_after}"]
    I --> L["reconcile_time 落桶<br/>active_workers -1"]
    J --> L
    K --> L
```

这张图也解释了为什么 `reconcile_total` 不能当对象数看：一个对象可以被处理很多次，而 `result` 的分布恰恰是这多次处理的分类统计。
---

## 第 3 章 Event：给人看的信号

如果只能保留一种输出，很多团队会选日志；但在 Kubernetes 生态里，值班的人第一眼看的是事件。`kubectl describe gpuJob foo` 最下面那一段 `Events:` 列表，能在一屏之内说清"拉取镜像失败""外部资源创建被拒绝""调度器绑定了节点"这类离散动作。这个可读性是日志给不了的，因为它挂在对象上、被 `kubectl` 主动聚合、不需要先知道日志在哪里。

但事件有三个天生的缺陷，写控制器的人必须知道：它会被聚合、会被限流、会被过期清理。这三件事都发生在框架与 API Server 内部，控制器代码层面完全无感。不理解这一点，就会写出"用事件做告警"这种在生产环境里注定失效的方案。

### 3.1 一条事件从 recorder 到 etcd

控制器发事件的对象是 recorder。`controller-runtime` 的 Manager 通过 `recorder.Provider` 提供两种：`GetEventRecorderFor(name)` 返回老的事件记录器，写的是 `core/v1` 的 Event；`GetEventRecorder(name)` 返回新的记录器，写的是 `events.k8s.io/v1` 的 Event。前者在较新版本里已经标记为弃用，迁移方向是后者。两者的方法签名差别不小，老接口是：

```go
// 老接口：对象、类型、原因、消息模板
recorder.Eventf(job, corev1.EventTypeWarning, "ExternalResourceFailed",
	"failed to create storage volume %s: %v", volName, err)
```

新接口把"对象"拆成了 `regarding` 与 `related`，并多出 `action` 与 `note` 两个字段，语义更清楚：`regarding` 是事件讲的是谁，`related` 是牵涉到的次要对象（譬如是这个 CR 触发创建的那个 Pod），`reason` 是为什么，`action` 是做了什么，`note` 是给人读的一句话。事件类型仍然只有 `Normal` 与 `Warning` 两种，这是 API 层面的枚举，没有第三种。

无论哪个接口，调用都是同步返回、异步落盘。recorder 把事件塞进 broadcaster 的队列就返回，真正写入发生在后台 goroutine。这带来一个必须接受的事实：事件写入失败不影响 Reconcile，也不返回给调用方，只在控制器日志里留一条记录。事件从被调用那一刻起就是"尽力而为"的。

事件最终是一个普通的 Kubernetes 对象，存在 etcd 里，和其他对象共享同一套写入路径、限流与存储配额。这意味着事件多了不只是"日志脏"，而是实打实地占用 API Server 的写带宽与 etcd 的空间。一个每轮 Reconcile 都发事件的控制器，在五千个对象的规模下就是一个持续向 apiserver 灌写入的组件。

下图把这条路径完整画出，可以清楚看到聚合与限流发生在哪里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant R as Reconcile
    participant B as Broadcaster 队列
    participant C as EventCorrelator
    participant S as EventSink
    participant API as kube-apiserver
    participant E as etcd
    R->>B: Eventf 同步返回
    B->>C: 后台 goroutine 取出
    C->>C: 相同 source+object+type+reason<br/>10 分钟内超过 10 次则合并
    C->>C: 每个 source+object 桶容量 25<br/>之后每 5 分钟补 1 个
    alt 通过聚合与限流
        C->>S: 写入事件对象
        S->>API: Create 或 Patch
        API->>E: 持久化，默认保留 1 小时
    else 被限流
        C-->>C: 静默丢弃，不报错
    end
```

### 3.2 聚合与限流：两条会静默丢数据的机制

client-go 在 broadcaster 与 sink 之间放了一个 `EventCorrelator`，它做两件事：相似事件聚合与按对象限流。这两件事的默认参数决定了事件通道的实际容量，值得精确记住。

聚合的规则是：同一个 source、同一个 involvedObject、同一个 type、同一个 reason 的事件，如果在 10 分钟窗口内出现超过 10 次，就被合并成一条，消息前面加上 `(combined from similar events): ` 前缀，计数累加在事件对象的计数或 series 里。对控制器开发者来说，后果是：如果你在每轮 Reconcile 里发一条"外部资源尚未就绪"，那么用户看到的只会是一条被合并过的消息，既看不到次数，也看不到每次的细节。原本想表达"还在重试"，最终表达成了"发生过这个事"，信息量掉了一个量级。

**限流**的规则是：每个 source 与对象的组合有一个容量 25 的桶，桶满之后按每 5 分钟补 1 个的速率恢复，超出部分直接丢弃。注意是丢弃，不是排队、不是报错、不是降级。这条规则的设计意图很清楚——防止一个长期不健康的对象无限刷事件——但它同时也意味着，真正发生大规模故障、最需要事件来说明情况的时候，事件通道恰好是最先失效的那个。故障期间想靠事件回溯"哪些对象出了什么问题"，往往会发现只有最初那 25 条留了下来。

过期是第三条。kube-apiserver 的 `--event-ttl` 默认是一小时，超时的事件对象会被回收。这个值可以调大，代价是 etcd 里长期堆着大量事件对象，写入与压缩压力上升；调小则连"昨天那次事故当时报了什么"都查不到。想长期保留事件，正确的做法是把它导出到日志或对象存储，而不是调大 TTL。

三条机制叠加，结论很明确：事件是**尽力而为的补充数据**，适合解释现象，不适合作为可靠性判据。Kubernetes 的 API 文档里就是这么写的——事件可能被丢弃、去重、聚合，不应被依赖来做控制流；`client-go` 的新事件接口注释里也重复了这句提醒。

### 3.3 该发事件、写日志，还是改条件

三类输出各自擅长什么，落到具体的编码决策上，可以用一张表过。

| 需求 | 事件 | 日志 | 条件字段 |
| :--- | :--- | :--- | :--- |
| 用户需要在 `kubectl describe` 里看到"发生了什么" | 首选 | 兜底 | 写一句摘要 |
| 需要告警 | 不适合 | 不适合直接告警 | 配合指标 |
| 需要表达"当前不可用" | 不适合，事件是瞬时记录 | 不适合 | 首选 |
| 需要记录状态何时开始、持续多久 | 不适合，有 TTL | 可以，但查询成本高 | 首选，`lastTransitionTime` 就是为此存在 |
| 高频技术细节、入参出参 | 禁止 | 首选 | 禁止 |
| 需要事后审计与追溯 | 只有 1 小时 | 首选，依赖集中存储 | 仅当前状态 |
| 需要让同一集群里的其他控制器感知 | 不适合 | 不适合 | 首选，可被 watch |

按这张表，判断顺序可以固化成三步。先问这件事是"持续状态"还是"离散动作"：如果是持续状态，写条件，不要发事件；如果是离散动作，再问"用户是否需要看到它"：需要就发事件，不需要就写日志；最后问"这个动作是否高频"：高频动作即使需要被看见，也应该只在状态跃迁的那一次发事件，而不是每次尝试都发。

具体到语义，事件回答"系统对你的对象做了什么"，reason 应当是 `CreatedExternalResource`、`ExternalResourceFailed` 这类动作短语，只在动作真正发生的那次发出；日志回答"为什么走这条路"，可以带分支条件、错误原文与重试次数；条件回答"现在能不能用"，是取值为 `True` / `False` / `Unknown` 的状态机，语义由 Type 定义而不是消息。

三者之间有一个常见的衔接模式：Reconcile 计算出新的条件，与旧条件比较，只有发生跃迁时才发一条事件。这样事件的数量与跃迁次数同阶，而不是与 Reconcile 次数同阶。代码形态大致是：

```go
// 只在状态跃迁时发事件：旧条件与计算结果比较
oldCond := meta.FindStatusCondition(job.Status.Conditions, "Ready")
newCond := metav1.Condition{
	Type:               "Ready",
	Status:             metav1.ConditionFalse,
	Reason:             "ExternalResourceFailed",
	Message:            "storage volume creation failed",
	ObservedGeneration: job.Generation,
	LastTransitionTime: metav1.Now(),
}
if oldCond == nil || oldCond.Status != newCond.Status || oldCond.Reason != newCond.Reason {
	recorder.Eventf(job, nil, corev1.EventTypeWarning, newCond.Reason, "Provision",
		"storage volume creation failed")
}
meta.SetStatusCondition(&job.Status.Conditions, newCond)
```

这段代码里没有重试计数、没有错误原文，因为那两样属于日志。事件只承担"状态变了、原因是这个"的职责。

### 3.4 三个反模式

第一个反模式是每轮 Reconcile 都发事件。直接后果是被聚合成一条模糊消息、超出部分被限流丢弃；间接后果更严重——给 API Server 增加不必要的写压力，而这个压力在故障期间恰好最大。正确做法是把事件绑定到状态跃迁，而不是执行轮次。

第二个反模式是把敏感信息写进事件消息。事件对象对任何拥有 events 读权限的主体可见，而这类权限在集群里通常比 secrets 宽得多；事件还会出现在 `kubectl describe`、审计日志、事件导出管道、告警通知里。把 Secret 的内容、token、内部地址、用户的凭据片段拼进 message，等于把它们复制到一堆比原本更容易被读到的地方。消息里应该写"哪个资源创建失败"，而不是"用哪个 token 创建失败"。

第三个反模式是用事件表达状态。有些控制器把"是否就绪"写成事件，理由是"describe 就能看到"。但事件只留一小时，过了窗口，用户看对象时不知道它现在处于什么状态；事件也没有"最新一条为准"的语义。状态必须落在 `status.conditions`，事件只记录跃迁那一瞬间。

---

## 第 4 章 日志：结构化、分级与量级预算

日志最容易滥用：门槛最低，一行 `klog.Info` 就能写；也最容易变成负债，因为它把成本从运行时推给存储、查询和读日志的人。控制器的日志还有特殊之处——写入频率不受外部请求驱动，而受"多少对象正在失败"驱动，日志量可以在没有流量变化时突然涨两个数量级。

### 4.1 结构化与上下文

`controller-runtime` 用的是 `logr` 接口，底层实现通常是 zap。日志的写法决定了它后续能不能被检索：把变量拼进消息字符串，得到的是不可解析的文本；把变量作为键值对传入，得到的是可过滤的结构化字段。

上下文注入这件事框架已经做了一半。用 `builder` 构造控制器时，默认的 `LogConstructor` 会往 logger 里塞 `controller`、`controllerGroup`、`controllerKind` 三个字段，再加上每个请求的 `namespace` 与 `name`。也就是说，在 Reconcile 里直接 `log.Info(...)`，输出里已经带着对象身份，不需要手工再拼。真正需要手工处理的是两类情况：一是自己起的 goroutine 与后台任务，它们不在 Reconcile 的调用链上，必须显式传递 logger；二是需要补充业务维度时，用 `WithValues` 追加，而不是塞进消息。

```go
func (r *GPUJobReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	log := log.FromContext(ctx) // 已带 controller 与 namespace/name
	job := &myv1.GPUJob{}
	if err := r.Get(ctx, req.NamespacedName, job); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	// 业务维度用字段传入，便于按 phase 与 generation 聚合检索
	log = log.WithValues("phase", job.Status.Phase, "generation", job.Generation)
	log.V(1).Info("reconcile started", "observed", job.Status.ObservedGeneration)
	// ...
	return ctrl.Result{}, nil
}
```

字段命名要有约束。同一概念在不同路径里用不同键名（一会儿 `ns`、一会儿 `namespace`），查询就成了猜谜。团队内固定一组**保留键**：`controller`、`namespace`、`name`、`kind`、`phase`、`reason`、`duration`、`retry`，自定义字段不得与它们冲突。

不要打印整个对象。控制器里的对象带着完整 spec 与 status，序列化出来几 KB 很常见；五千个对象全量 resync 打一遍就是几十 MB。看字段只打关键字段，看差异打摘要，要完整快照用 `kubectl get -o yaml`。

### 4.2 级别的判据

日志级别不是"重要程度"的度量，而是"这条日志应该被谁、在多长时间里持续打开"的度量。按这个理解，级别可以这样划：

| 级别 | 内容 | 典型例子 | 频率上限 | 生产是否常开 |
| :--- | :--- | :--- | :--- | :--- |
| V(0) | 每轮至多一条的关键决策与结果 | 创建了从属对象、进入终态、返回可重试错误 | 每轮 1 条 | 是 |
| V(1) | 状态变化与外部调用的结果摘要 | 条件跃迁前后、外部 API 调用耗时与结果码 | 每轮 3 到 5 条 | 是 |
| V(2) | 技术细节与入参快照 | 字段 diff、请求参数、缓存命中情况 | 每轮 10 条以上 | 按需打开 |
| V(4) 及以上 | 本地调试与逐行跟踪 | 每个分支的进入与退出 | 不设上限 | 否 |

这个划分的关键在 V(0) 的约束：每轮最多一条。日志爆炸往往不是因为开了 debug，而是 V(0) 写了七八条——每条都"重要"，加起来就是每轮七八条。运维看到的是 info 一天几十 GB，开发者觉得"我只记录了关键步骤"。

级别还决定保留策略：V(0) 长期保留用于复盘，V(1) 保留数天到数周，V(2) 只能按需打开并有自动关闭机制。三类混在一个流里，最终一定是"为了保留 V(0) 而把 V(2) 全留下"，成本失控。

### 4.3 每轮 Reconcile 的日志量估算

日志量的直觉通常是错的。人的直觉是"对象越多日志越多"，而在稳态下这几乎不成立：对象越多，单个对象的处理频率反而越低。

以 `controller-runtime` 默认的 resync 周期 10 小时为例（该默认值带约 10% 的抖动，具体以对应版本文档为准）。一万个对象，每轮一条 V(0)，那么每小时产生的日志量是：

```
10000 条 / 10 小时 = 1000 条/小时 ≈ 0.28 条/秒
```

这个量级可以忽略，一条日志按 300 字节算，一天不到 10 MB。稳态不是问题。

问题出在**失败路径**。假设有一千个对象因为某个下游 API 故障而持续失败，控制器返回 error，框架做指数退避重试并叠加队列层的限速。假设在退避收敛之后，每个对象平均每 30 秒被重试一次，每次重试写 3 条日志（进入、失败、退出），那么：

```
1000 个对象 × 每 30 秒一轮 × 3 条 = 100 条/秒
100 条/秒 × 300 字节 ≈ 30 KB/秒 ≈ 2.6 GB/天
```

这还只是一千个对象、每轮三条的保守估计。如果错误路径里顺手打了完整对象或堆栈，单条日志膨胀到 2 KB，同样的对象数会变成每天 17 GB。以上数字是示例推算，用于说明量级，不代表任何具体环境的实测。

这个估算给出两个结论。其一，日志治理的着力点在失败路径而非稳态路径，手段是错误日志去重：同一原因只在第一次记详细信息，后续用计数器指标体现，日志里留一条带抑制计数的摘要。其二，退避策略本身就是日志的阀门，限速器封顶时间调大，日志量同步下降，代价是恢复后收敛变慢，这个联动在调参时经常被忽略。

还有一处容易被忽略的放大：事件导出。如果集群里跑着把事件转成日志或指标的组件，那么每一条被限流机制放行的事件都会再产生一份日志。控制器侧的事件反模式，最终会以别人日志系统的成本体现出来。

到这一章为止，可观测的三条腿——指标、事件、日志——都说完了，加上 status 里的条件，构成了控制器对外的全部表达。剩下的问题是：这些表达是否真的对应它的行为。这就要靠测试来回答，而测试的难度恰恰来自第 1 章说的那件事：它的输入是集群状态。
---

## 第 5 章 测试的三个层次

写控制器测试的人，第一个遇到的问题通常不是"怎么断言"，而是"怎么把控制器跑起来"。普通服务的测试可以只调一个函数、只起一个进程；控制器的测试需要一个 API Server 来接收对象、一个 watch 来触发队列、一个缓存来提供读取，任何一环缺失都无法验证真实行为。

Kubernetes 生态给出的答案是三层：纯函数单测、envtest 集成测试、真集群 e2e。三层的分界线不在"测试写得多细"，而在"被测对象的输入是什么"——输入是内存里的结构体，就用单测；输入需要 API Server 语义，就用 envtest；输入需要整个集群（调度、kubelet、网络、存储），只能用 e2e。

### 5.1 单元测试：纯函数与内存客户端

单测覆盖的是"给定输入，输出是否确定"的那部分逻辑。控制器里适合抽成纯函数的东西比想象中多：状态机推进（当前 status 加观测结果，得到新 status 与是否需要重排队）、版本转换（`ConvertTo` / `ConvertFrom`）、从属对象的名字与标签生成、期望状态与现状的差异计算、条件字段的合并规则。这些函数的输入输出都是结构体，测试不需要任何集群。

```go
func TestNextCondition(t *testing.T) {
	tests := []struct {
		name     string
		current  myv1.Phase
		observed myv1.Observed
		want     myv1.Phase
		requeue  bool
	}{
		{"从 Pending 进入 Running", myv1.Pending, myv1.Observed{Running: true}, myv1.Running, false},
		{"外部资源未就绪保持 Pending", myv1.Pending, myv1.Observed{Ready: false}, myv1.Pending, true},
		{"失败进入 Failed", myv1.Running, myv1.Observed{Failed: true}, myv1.Failed, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, requeue := nextCondition(tt.current, tt.observed)
			if got != tt.want || requeue != tt.requeue {
				t.Fatalf("got (%v, %v), want (%v, %v)", got, requeue, tt.want, tt.requeue)
			}
		})
	}
}
```

介于两者之间的是 `controller-runtime` 的 fake client：它用内存存储实现 `client.Client`，能让 Reconcile 在没有真实组件时跑完一遍，速度很快。但它不经过 API Server，CRD 校验、默认值、status 子资源、finalizer 与删除时间戳的处理都与真实集群有差异，具体以对应版本文档为准。用它测分支可以，断言"在集群里会这样表现"不可靠，那类断言应当交给 envtest。

### 5.2 envtest：真实的 API Server，不真实的集群

envtest 的做法是用一个测试进程启动一套本地控制面：一个 etcd，一个 kube-apiserver，仅此而已。没有 kubelet，没有 scheduler，没有 controller-manager，没有任何内置控制器。这个"缺"是它的本质特征，不是配置遗漏。

在这个环境里，凡是 API Server 负责的行为都是真实的：CRD 校验会拒绝非法字段，结构默认值会被填充，status 子资源与主资源分开更新，finalizer 会让对象删除时先进入 `deletionTimestamp`，resourceVersion 的乐观并发会真的冲突，watch 语义与真实集群一致。这些正是控制器最容易出错的地方，也是 envtest 的价值。

同样在这个环境里，凡是控制器之外的东西负责的行为都不存在，而这一点经常被忽略。

| 能力 | envtest 支持情况 | 说明 |
| :--- | :--- | :--- |
| CRD 的 schema 校验与默认值 | 能 | API Server 侧行为，与生产一致 |
| status 子资源 | 能 | 前提是 CRD 里声明了 subresource |
| finalizer 的删除流程 | 能 | 删除请求由 API Server 处理，会设置 `deletionTimestamp` |
| 乐观并发与 resourceVersion 冲突 | 能 | 可以真实构造出冲突并验证重试 |
| watch 与缓存的同步行为 | 能 | 验证控制器对事件的处理顺序 |
| OwnerReference 的级联删除（GC） | 不能 | 没有 controller-manager，对象不会被真正回收 |
| Pod 被调度到节点 | 不能 | 没有 scheduler，Pod 会一直 Pending |
| 容器真的启动 | 不能 | 没有 kubelet |
| Deployment 创建 ReplicaSet | 不能 | 没有内置控制器 |
| 准入 webhook 的 TLS 链路 | 部分 | 需要自己起 webhook server 并注入证书，摩擦较大 |
| 节点、网络、存储、镜像 | 不能 | 必须放到 e2e |

表里最值得记住的是 GC 那一行。官方文档专门提醒过：envtest 里没有垃圾回收，即使设了 OwnerReference，从属对象在 CR 删除后也不会自动消失。想验证删除语义，应当断言 OwnerReference 是否被正确设置（Kind、APIVersion、Name、UID、Controller 标志），而不是断言从属对象是否存在。搞不清楚这一条，写出的删除测试往往是**假绿**。

同理，依赖 Pod 真正就绪的逻辑不该放进 envtest：控制器里若有"等 Deployment 的 Pod 全部 Ready 才把条件置 True"的一段，envtest 里永远不会触发，测试只能验证到 Pending 之前的半程。

### 5.3 e2e：真集群里的最后一道

e2e 跑在真实集群上，通常是 kind 或 k3d，也可以用临时云集群。它覆盖跨组件行为：Pod 真的被调度并被 kubelet 拉起来、Service 真的能通、存储真的挂上、级联删除真的发生。这些 envtest 一个都测不了。

代价明显。起一个 kind 集群是分钟级，等 Pod 就绪也是分钟级，完整 e2e 套件跑十几分钟很常见（示例推算，取决于集群规模与镜像拉取速度）。跑得慢、占资源、容易 flaky，失败原因可能来自网络、镜像仓库或节点资源。

所以 e2e 只该覆盖"必须是真的才能验证"的那部分，典型的有三条：控制器创建出来的工作负载确实跑起来了、删除 CR 之后整棵资源树确实被回收、Operator 升级（镜像版本变化）之后已有对象仍然被正确接续处理。

### 5.4 三层怎么分工

三层的分工不按"重要性"排，而按反馈速度与真实性排。

| 层次 | 覆盖什么 | 不覆盖什么 | 反馈时间与占比 |
| :--- | :--- | :--- | :--- |
| 单元测试 | 状态计算、版本转换、命名与差异判定 | 任何依赖 API Server 语义的行为 | 毫秒级，占六到七成 |
| envtest | CRUD、校验与默认值、status 子资源、finalizer、乐观并发、Reconcile 真实行为 | 调度、容器、GC、外部系统 | 启动 2 到 5 秒、套件 10 到 60 秒（示例推算），占二到三成 |
| e2e | 调度、容器就绪、级联删除、升级 | 细节分支，跑一遍成本太高 | 分钟级，占 5% 到 10% |

反馈越快的层次应承担越多用例，因为开发者愿意频繁运行。比例的依据是"每一次失败发现的时间成本"：被单测抓到是几秒，被 envtest 抓到是几十秒，被 e2e 抓到是十几分钟外加一次上下文切换。把用例往快的层次挪收益是线性的；把测不了的东西硬塞进去，得到的是假绿。

下图把三层与被测输入的对应关系画出来，可以看到越往上，输入越接近真实集群，覆盖范围越宽但反馈越慢。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart BT
    A["单元测试 60%-70%<br/>输入：结构体与内存 client<br/>毫秒级，最稳定"] --> B["envtest 20%-30%<br/>输入：真实 API Server 语义<br/>秒级，覆盖 CRUD 与 Reconcile"]
    B --> C["e2e 5%-10%<br/>输入：整个集群<br/>分钟级，覆盖调度与容器"]
    A -.-> D["只到这里：分支、状态计算、版本转换"]
    B -.-> E["只到这里：校验、默认值、finalizer、乐观并发"]
    C -.-> F["只到这里：Pod 就绪、级联删除、升级"]
```

---

## 第 6 章 envtest 的实操

envtest 是三层的中间层，也是最容易被写坏的一层。写坏的方式很集中：二进制路径配置错、控制面启动与停止的生命周期管错、用 `time.Sleep` 等异步结果、把 envtest 测不了的东西硬塞进去。这一章按这四类问题展开。

### 6.1 二进制从哪来

envtest 需要两个可执行文件：`kube-apiserver` 与 `etcd`。官方文档描述的资产目录里通常还带 `kubectl`，但测试本身依赖的是前两个。默认查找路径是 `/usr/local/kubebuilder/bin`，可以通过环境变量 `KUBEBUILDER_ASSETS` 覆盖，也可以在 `Environment` 结构体上直接指定 `BinaryAssetsDirectory`。较新的版本还提供了 `DownloadBinaryAssets` 与配套的版本号字段，让测试自己下载，省掉手工准备。

版本选择有一条硬约束：API Server 版本应与生产集群的次版本对齐。CRD 行为、默认值、准入策略在不同版本间有差异，用 1.30 的 apiserver 测 1.28 的集群，测出来的"通过"未必成立。CI 里用 `setup-envtest` 之类工具按版本拉取资产并缓存，避免每次流水线下载几十 MB。

CRD 的路径由 `CRDDirectoryPaths` 指定，指向 `config/crd/bases` 即可。这里建议把 `ErrorIfCRDPathMissing` 设为 `true`：路径写错时默认行为是静默跳过，测试会因为"CRD 不存在"而以各种奇怪的方式失败，排查成本远高于让启动直接报错。

启动超时值得留意。`ControlPlaneStartTimeout` 与 `ControlPlaneStopTimeout` 默认都是 20 秒，冷启动的 CI 容器里偶尔不够，表现为"本地能过、流水线偶发超时"。调大延长失败发现的等待，调小会在慢机器上假失败，取舍见下表。

| 参数 | 常用值 | 调大的代价 | 调小的代价 |
| :--- | :--- | :--- | :--- |
| `ControlPlaneStartTimeout` | 20s 起步 | 启动真的失败时要等更久才报错 | 冷启动机器上假失败 |
| `Eventually` 的 timeout | 5-30s | 失败用例整体变慢 | 慢机器上 flaky |
| `Eventually` 的 polling | 100-500ms | 结果发现得晚 | apiserver 被测试轮询压出噪声 |
| `MaxConcurrentReconciles` | 1 | 并发写冲突、外部系统压力上升 | 大批对象收敛慢 |
| `ReconciliationTimeout` | 按外部调用最坏耗时设 | 卡住的 worker 占得更久 | 慢调用被误杀，产生可重试错误 |

### 6.2 生命周期与 TestMain

一套控制面只在一个测试包里启动一次，放 `TestMain` 最自然。这里有个 Go 的经典陷阱：`os.Exit` 不执行 `defer`，不能把 `testEnv.Stop()` 写成 `defer`，否则控制面进程泄漏，退出时留下孤儿 etcd 与 apiserver。

```go
var (
	testEnv   *envtest.Environment
	cfg       *rest.Config
	k8sClient client.Client
)

func TestMain(m *testing.M) {
	testEnv = &envtest.Environment{
		CRDDirectoryPaths:     []string{filepath.Join("..", "config", "crd", "bases")},
		ErrorIfCRDPathMissing: true,
	}
	var err error
	// Start 会启动 etcd 与 kube-apiserver，并安装 CRD
	cfg, err = testEnv.Start()
	if err != nil {
		fmt.Fprintf(os.Stderr, "start envtest: %v\n", err)
		os.Exit(1)
	}

	code := m.Run()

	// 先 Stop 再 Exit：defer 在这里不会执行
	if err := testEnv.Stop(); err != nil {
		fmt.Fprintf(os.Stderr, "stop envtest: %v\n", err)
	}
	os.Exit(code)
}
```

多个测试包各自启一套控制面可行，envtest 会自动选空闲端口，代价是每包多几秒；共享一套控制面时要注意隔离：不同用例别用同一对象名，最好各用独立 namespace 并在结束时清理。

### 6.3 四步模板

一个 envtest 用例的骨架可以固定成四步：建对象、启动被测逻辑、断言最终状态、清理。

第一步是建对象，要区分意图：验证"用户创建 CR 之后发生什么"，就只建 CR；验证"控制器对某个中间状态的响应"，可以连同从属对象一起建好，构造失败路径时常用。

第二步是启动被测逻辑，有两种跑法，取舍不同。

| 跑法 | 速度 | 验证了什么 | 不验证什么 |
| :--- | :--- | :--- | :--- |
| 直接调用 `Reconcile` | 最快，同步返回 | Reconcile 函数本身的逻辑与写入结果 | watch、队列、并发、缓存、启动顺序 |
| 起一个真实的 Manager | 慢几秒 | 控制器装配、watch、队列、缓存同步、并发度 | 与集群其他组件（调度、kubelet）的交互 |

直接调用适合覆盖分支，因为一轮 Reconcile 的输入输出都是确定的；起 Manager 适合覆盖"装配是否正确"，因为很多问题（watch 的资源没注册、RBAC 缺失、缓存没同步就开跑）只有在真实启动路径里才会暴露。

第三步是断言最终状态。这里必须接受一件事：起了 Manager 之后，Reconcile 是异步发生的，写入不是同步可见的。

第四步是清理。envtest 里的对象不会自动消失（尤其是带 finalizer 的对象），用例之间要显式删除，或者用独立 namespace 并在 `t.Cleanup` 里删掉整个 namespace。

下面是一个起 Manager 并用 `Eventually` 断言的完整骨架：

```go
func TestGPUJobCreatesDeployment(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	mgr, err := ctrl.NewManager(cfg, ctrl.Options{
		Scheme:  scheme,
		Metrics: metricsserver.Options{BindAddress: "0"}, // 测试里不暴露指标端口
	})
	if err != nil {
		t.Fatal(err)
	}
	r := &GPUJobReconciler{Client: mgr.GetClient(), Scheme: mgr.GetScheme()}
	if err := r.SetupWithManager(mgr); err != nil {
		t.Fatal(err)
	}
	go func() {
		if err := mgr.Start(ctx); err != nil {
			t.Logf("manager stopped: %v", err)
		}
	}()
	// 等缓存同步完成再创建对象，否则可能错过第一次事件（不过 resync 会兜底）
	if !mgr.GetCache().WaitForCacheSync(ctx) {
		t.Fatal("cache did not sync")
	}

	job := &myv1.GPUJob{
		ObjectMeta: metav1.ObjectMeta{Name: "demo", Namespace: "default"},
		Spec:       myv1.GPUJobSpec{Replicas: 3},
	}
	if err := mgr.GetClient().Create(ctx, job); err != nil {
		t.Fatal(err)
	}

	key := types.NamespacedName{Name: "demo", Namespace: "default"}
	Eventually(func(g Gomega) {
		var dep appsv1.Deployment
		g.Expect(mgr.GetClient().Get(ctx, key, &dep)).To(Succeed())
		g.Expect(dep.Spec.Replicas).NotTo(BeNil())
		g.Expect(*dep.Spec.Replicas).To(Equal(int32(3)))
	}).WithTimeout(10 * time.Second).WithPolling(200 * time.Millisecond).Should(Succeed())
}
```

### 6.4 Eventually：异步断言唯一正确的写法

envtest 测试里最常见的写法错误是 `time.Sleep`。它的变体很多：睡两秒再断言、睡五秒再看、在循环里睡一秒查一次。这些写法的共同问题是把"等待多久"变成了一个猜出来的常数，而这个常数在本地跑得通、在 CI 上不够，于是团队开始把它调大，测试越来越慢，最后还是偶发失败。

正确的做法是轮询断言，Gomega 的 `Eventually` 就是为这件事准备的：它接受一个函数，按固定间隔反复调用，直到成功或超时；函数内部可以用 `Gomega` 实例做多条断言，第一次失败就重试整个块。

```go
// 等待三个条件同时成立，任何一条不满足都重试整个块
Eventually(func(g Gomega) {
	var job myv1.GPUJob
	g.Expect(k8sClient.Get(ctx, key, &job)).To(Succeed())
	g.Expect(job.Status.Phase).To(Equal(myv1.Running))
	g.Expect(meta.IsStatusConditionTrue(job.Status.Conditions, "Ready")).To(BeTrue())
}).WithTimeout(15 * time.Second).WithPolling(250 * time.Millisecond).Should(Succeed())
```

超时时间的选择有一个简单依据：它应当大于"被测路径上最慢的外部调用"，而不是一个凭感觉的整数。轮询间隔则不宜过小，100 到 500 毫秒是常见范围；间隔太小会让 envtest 的 apiserver 承受大量读请求，在并发用例多时反而制造噪声。

与 `Eventually` 对应的是 `Consistently`，用于断言"某件事在一段时间内不应该发生"。它在验证反模式时特别有用，譬如"重试期间不应该重复创建从属对象""状态稳定后不应该再产生写请求"。

```go
// 两秒内从属对象数量不应变化：验证幂等与去重
Consistently(func() int {
	var list appsv1.DeploymentList
	_ = k8sClient.List(ctx, &list, client.InNamespace("default"))
	return len(list.Items)
}, 2*time.Second, 200*time.Millisecond).Should(Equal(1))
```

如果被测逻辑是同步的（直接调用 Reconcile），用普通的 `Get` 加断言就够了，不需要 `Eventually`。判断标准很简单：写入是否由另一个 goroutine 触发。是，就用轮询；不是，就直接断言。

### 6.5 envtest 测不了的三件事与替代方案

第一件是 webhook 的 TLS 链路。envtest 支持安装 webhook 并生成证书，但那要求测试进程自己起 webhook server、把 CA 注入 CRD 或准入配置、处理端口与证书路径，摩擦远大于收益。更实际的做法是把逻辑与传输层拆开：准入逻辑写在 `ValidateCreate`、`ValidateUpdate`、`ValidateDelete` 里，测试直接调这些方法断言警告与错误；转换逻辑写在 `ConvertTo` / `ConvertFrom` 里，测试在内存里做往返。TLS 与注册留给 e2e，那部分出错的表现通常是"准入被拒绝"，一眼可见。

第二件是 Pod 真的被调度、被拉起来。envtest 里没有 scheduler 与 kubelet，Pod 会停在 Pending，状态字段永远是空的。可行的替代是断言控制器交给集群的期望状态是否正确：Pod 模板里的 nodeSelector、亲和性、容忍、资源请求、卷挂载是否与 CR 语义一致，Deployment 的副本数与更新策略是否符合预期。至于"这些 Pod 真的能被调度到有 GPU 的节点上"，属于调度器与节点侧的事，由 e2e 或集群侧准入策略保证。

第三件是与外部系统的交互。控制器调用的云 API、存储服务、认证服务在 envtest 里都不存在，而这类依赖往往是最容易出错的（超时、限流、部分成功、幂等键）。做法是把外部交互抽成接口，在测试里注入可控实现：正常返回成功，异常返回超时或错误，恢复时从失败切回成功。这样"失败与恢复"这个最难在真实环境构造的场景，反而成了 envtest 里最好写的用例。

下图是 envtest 的环境组成与缺失部分，缺的那几块正是三层测试的分界线。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph TEST["测试进程"]
        M["Manager 与 Reconcile"]
        C["client / cache"]
    end
    subgraph ENV["envtest 启动的控制面"]
        API["kube-apiserver"]
        ETCD["etcd"]
    end
    subgraph MISSING["envtest 不存在"]
        SCH["scheduler"]
        CM["controller-manager"]
        KL["kubelet"]
        NET["网络与存储插件"]
    end
    C -->|"CRUD 与 watch"| API
    API --> ETCD
    M --> C
    SCH -.->|"缺失：Pod 不被调度"| API
    CM -.->|"缺失：无 GC 与内置控制器"| API
    KL -.->|"缺失：容器不会启动"| API
    NET -.->|"缺失：无真实网络与卷"| API
```

一个衍生结论是：envtest 的用例设计要从"这个行为由谁负责"出发，而不是从"我想验证什么"出发。由 API Server 负责的行为，envtest 给的是真值；由其他组件负责的行为，envtest 给的是空白。把空白当成真值来断言，是这一层最常见的假绿来源。
---

## 第 7 章 必须覆盖的七类场景

写法千差万别，覆盖面却可以枚举。控制器的行为空间大致由七个场景构成，缺一个就会在某一类变更上失去保护。下表是清单的浓缩版，后面对每一类补充机制要点。

| 场景 | 构造方式 | 关键断言 | 通常所在层次 |
| :--- | :--- | :--- | :--- |
| 创建路径 | 创建一个只含 spec 的 CR | 从属对象的字段、OwnerReference、`observedGeneration`、就绪条件 | envtest |
| 更新路径 | 修改 CR 的 spec | 从属对象被更新、旧资源被回收、generation 与 status 对齐 | envtest |
| 删除路径 | 加上 finalizer 后删除 CR | `deletionTimestamp` 出现、外部资源清理被调用、finalizer 移除后对象消失 | envtest |
| 幂等性 | 对同一对象连续调用两次 Reconcile | 第二次不产生额外写入，从属对象 `resourceVersion` 不变 | envtest 或单测 |
| 失败与恢复 | 注入一个可控的外部依赖错误 | 错误被记录、条件反映失败、恢复后收敛 | envtest |
| 并发 | 两个对象同时争抢同一份全局资源 | 没有超卖、没有丢更新，`-race` 无告警 | envtest |
| 版本转换 | 用 v1 写入、按 v2 读取（或反之） | 字段映射无损，hub 版本的语义完整 | 单测为主 |

创建路径要断言的不只是"对象存在了"，还有归属关系。从属对象的 `OwnerReference` 必须带上正确的 `APIVersion`、`Kind`、`Name`、`UID`，并把 `Controller` 标志置为真，否则 GC 在生产环境里不会认这层关系；envtest 里没有 GC，这一点无法通过"删了之后从属对象消失"来间接验证，只能直接断言。`observedGeneration` 与 CR 的 `generation` 是否一致，则是"控制器已经处理过这一版 spec"的唯一凭据，更新路径尤其依赖它。

更新路径最容易出问题的是自触发循环：Reconcile 更新 status，status 更新又触发一次 watch，下一轮再做一次同样的更新。用 `GenerationChangedPredicate` 之类的谓词过滤 status 更新是常见解法；测试里用 `Consistently` 断言"稳定之后写请求不再增长"。

删除路径的核心是顺序：删除 CR 后 API Server 先设 `deletionTimestamp` 并保留对象，控制器清理完外部资源、移除 finalizer，对象才真正消失。测试按这个顺序断言：`deletionTimestamp` 出现、外部清理调用被记录、finalizer 被移除、`Get` 返回 NotFound。任何一步断错，测试都会在某种故障下假绿。

幂等性有个很干净的断言：连续调用两次 Reconcile，第二次结束时读从属对象的 `resourceVersion`，没变化就说明第二次没有写入。这比"结果看起来一样"可靠，因为它验证的是"没写"，而不只是"写成了同样的值"。

失败与恢复是最值得投入的一类，因为它构造起来最难、生产里最常发生，而在 envtest 里反而最容易做。把外部交互抽成接口，注入一个"第一次失败、之后成功"的实现，就能验证控制器是否正确地记录了失败、是否在恢复后收敛、是否在重试期间没有重复创建资源。

并发要测的不是同一对象被并发处理——工作队列保证同一个 key 不会同时被两个 worker 处理，这不需要证明。要测的是不同对象之间的共享状态：两个 CR 同时申请同一份配额或操作同一份外部资源。这类竞态在 `go test -race` 下跑，断言**不变量**（譬如已分配总量不超过上限）而不是执行顺序。

版本转换的主体是纯函数：`ConvertTo` 与 `ConvertFrom` 在内存里往返，断言字段无损、注释与标签不丢、hub 版本能承载全部信息。要在 envtest 里验证"v1 写、v2 读"，需要跑 conversion webhook，摩擦不小；多数团队把转换做成纯函数单测，envtest 只覆盖单版本 CRUD。多版本存储的细节见 [[云原生/Operator工程实践/04 CRD 多版本与 Conversion Webhook|CRD 多版本]]。

下图把七类场景落在对象的生命周期上，可以看到它们覆盖的是状态机的不同边，而不是重复测同一个节点。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> Created: ① 创建路径
    Created --> Updated: ② spec 变化
    Updated --> Updated: ④ 幂等（重复 reconcile 结果一致）
    Updated --> Failing: ⑤ 外部依赖失败
    Failing --> Updated: ⑤ 依赖恢复
    Created --> Deleting: ③ 带 finalizer 删除
    Updated --> Deleting
    Failing --> Deleting
    Deleting --> [*]: finalizer 移除
    note right of Created: ⑥ 并发：不同对象争抢共享资源
    note right of Updated: ⑦ 版本转换：v1 写 v2 读
```

---

## 第 8 章 反例与上线前检查

前几章的判据如果只停留在原则上，落地时仍然会走样。下面三个反例都来自真实项目里出现过的写法，每一个都配上"应该改成什么"。

第一个反例是把 CR 名当指标标签。开发环境只有十来个对象，毫无问题；生产几万个对象后，监控后端抓取超时，删除对象后 series 还在，内存只增不减。它的隐蔽之处是不会让 Operator 自己出错，只会让观测系统先垮掉，团队在故障时既没有指标也没有日志。改法是把"按对象定位"交给日志与 `kubectl`，指标只保留可枚举维度：控制器名、结果、资源类型、阶段；确实需要"某个对象卡了多久"，就做成聚合数字（失败超过阈值的对象数）。

第二个反例是每轮 Reconcile 都发事件。开发时觉得"用户能看到控制器在努力"，生产上表现为刷屏、被聚合成一条模糊消息、超出部分被限流丢弃，并在故障期间给 API Server 增压。改法是只在**状态跃迁**时发一条，事件写清"变了什么"，细节交给日志。

第三个反例是用 `time.Sleep` 等 Reconcile 完成。本地能过，CI 偶发失败，于是把睡眠从两秒改成十秒，测试变慢而失败率不降。根因是把异步等待写成了对具体时长的猜测。正确做法是 `Eventually` 轮询，让等待由条件是否满足决定。

与这三个并列的还有第四个：用事件做告警。它不属于编码反例，而是架构反例，机制上的理由在第 3 章已经说清——事件会被聚合、限流、过期。告警应当建立在指标之上，事件只作为排障时的解释材料。

上线前可以按下面这张表逐项过一遍，每一条都对应前面某一段的结论。

| 检查项 | 通过标准 | 对应风险 |
| :--- | :--- | :--- |
| 四类指标是否齐备 | Reconcile、队列、受管对象、业务语义都能在 `/metrics` 里找到 | 排障时缺少入口 |
| 是否有高基数标签 | 没有 CR 名、UID、错误原文、无上界的 namespace | 监控后端被拖垮 |
| 事件是否只在跃迁时发 | 事件数量与状态变化次数同阶，不与 Reconcile 次数同阶 | 事件通道被限流 |
| 日志是否遵守级别 | V(0) 每轮至多一条，失败路径有去重 | 日志成本失控 |
| 条件是否可观测 | 每个条件带 `observedGeneration` 与 `lastTransitionTime` | 无法判断对象卡在哪 |
| envtest 是否覆盖七类场景 | 创建、更新、删除、幂等、失败恢复、并发、转换都有用例 | 某类变更失去保护 |
| 异步断言是否用轮询 | 测试代码里没有 `time.Sleep` | 测试 flaky |
| envtest 资产是否固定版本 | CI 里 apiserver 版本与生产次版本对齐并缓存 | 本地通过、生产失败 |

---

## 小结

Operator 的观测与测试之所以难，是因为它的输入是集群状态而不是请求。这个错位带来两串后果。第一串在观测侧：失败主要表现为"没做"，所以指标必须围绕收敛能力设计，事件只能解释现象，日志必须控制量级，状态必须写进条件。第二串在测试侧：输入需要 API Server 才能构造，所以纯函数单测只能覆盖状态计算，真实行为要靠 envtest，跨组件行为只能靠 e2e。

四类指标里，前三类的大部分由框架免费提供，真正要投入的是受管对象数量与业务语义；一旦自建指标，**基数**就是第一约束，CR 名进标签是这条路上最贵的一次失误。事件的三条机制——聚合、限流、过期——决定了它只能是补充数据，也解释了以事件为数据源的告警为何在故障时最先失效。

测试的边界同样不是靠经验划的，而是靠"这个行为由谁负责"划的。API Server 负责的，envtest 给真值；其余组件负责的，envtest 给**空白**。把空白当真值，写出来的测试会在最需要它的时候失去意义。

落地这件事不需要一次做完。先补齐四类指标与条件字段，让控制器可以被观察；再把七类场景里最容易出事的删除与失败恢复补上，让变更可以被验证；最后才考虑把 e2e 与告警体系建起来。顺序反了，投入会花在还看不见效果的地方。

---

## 参考资料

1. Kubernetes SIG. [controller-runtime 控制器指标定义](https://github.com/kubernetes-sigs/controller-runtime/blob/main/pkg/internal/controller/metrics/metrics.go)——`reconcile_total`、`reconcile_time_seconds`、`active_workers` 等指标的源码定义与标签。
2. Kubernetes SIG. [controller-runtime 工作队列指标键](https://github.com/kubernetes-sigs/controller-runtime/blob/main/pkg/metrics/workqueue.go)——`workqueue_` 系列指标名与子系统定义。
3. Kubernetes SIG. [controller-runtime 指标服务器选项](https://github.com/kubernetes-sigs/controller-runtime/blob/main/pkg/metrics/server/server.go)——`metricsserver.Options` 的 `BindAddress`、`SecureServing`、`FilterProvider`。
4. Kubernetes SIG. [controller-runtime recorder 包](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/recorder)——`GetEventRecorder` 与已弃用的 `GetEventRecorderFor` 的接口说明。
5. Kubernetes SIG. [envtest 包文档](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/envtest)——`Environment` 的字段、默认启动超时与二进制解析规则。
6. Kubebuilder. [Configuring envtest for integration tests](https://book.kubebuilder.io/reference/envtest.html)——控制面组成、环境变量、无垃圾回收的提醒。
7. Kubernetes. [client-go 事件聚合与限流实现](https://github.com/kubernetes/client-go/blob/master/tools/record/events_cache.go)——聚合窗口、桶容量与补充速率的默认值。
8. Kubernetes. [events.k8s.io/v1 Event API 参考](https://kubernetes.io/docs/reference/kubernetes-api/cluster-resources/event-v1/)——`regarding`、`reportingController`、`series` 等字段语义与事件可用性说明。
9. Kubernetes. [kube-apiserver 命令行参考](https://kubernetes.io/docs/reference/command-line-tools-reference/kube-apiserver/)——`--event-ttl` 默认一小时。
10. Gomega. [Asynchronous Assertions](https://onsi.github.io/gomega/#eventually)——`Eventually` 与 `Consistently` 的用法。
11. Prometheus. [Histograms and summaries](https://prometheus.io/docs/practices/histograms/)——直方图分位数计算与桶设计的前提。

---

> [!note] 思考题
> 1. 如果只能加三个指标来覆盖一个 GPU Operator 的运维需求，你会选哪三个？它们的标签分别是什么，为什么其余候选被排除？
> 2. 事件被限流丢弃时不会报错，那么故障期间"用户看不到自己对象发生了什么"这件事，应该由哪一层来兜底？
> 3. envtest 里没有垃圾回收，那么"finalizer 清理逻辑正确"这个结论，你认为需要几层测试叠加才能成立？
> 4. 一个对象失败后进入指数退避，日志量随之下降但故障仍然存在。你会用哪个指标把"故障仍然存在"这件事持续暴露出来？
> 5. 如果要给 Operator 自身定义 SLO，指标层的哪个数字最接近"用户可感知的可用性"，它的分母应该是什么？