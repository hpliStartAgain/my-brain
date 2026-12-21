---
title: "07 RDMA 故障定位——丢包、PFC storm 与拥塞诊断"
date: 2026-12-16
tags: [RDMA, 网络, 故障排查, 可观测性]
keywords: [perfquery, PortXmitWait, ibdiagnet, iblinkinfo, ibnetdiscover, PFC storm, ECN, DCQCN, incast, 慢节点, 差分计数, 三层判别树]
aliases: [RDMA 故障定位, PFC storm 排查, RDMA 丢包诊断]
---

# 07 RDMA 故障定位——丢包、PFC storm 与拥塞诊断

**摘要：**

与传统网络或存储故障不同，RDMA 线上故障最难缠的地方在于它绝大多数时候根本不报错，只会静默地把底层异常翻译成一句「训练变慢了」。链路丢包会被 RC 可靠重传吸收成延迟，缓冲打满会被 PFC 暂停抹平成等待，网卡协商降速时端口状态依然显示为 Active，GPUDirect 失效后数据绕一圈主机内存照样算完。本文带你建立一套「先分段、再取证、最后才动手」的故障定位方法：先用差分快照把笼统的「变慢」拆成物理丢包、拥塞、PFC 反噬、硬件降级、软件路径退化和上层调度六类可测量分段，避开绝对值清零与回绕陷阱；随后串起 IB 侧五件套诊断工具与 RoCE 侧三处计数入口，重点讲透 `PortXmitWait` 为什么是拥塞最直接的过程证据以及它的 `CapMask` 恒零陷阱，并给出 DCQCN 四象限核验判据；接着展开 PFC storm 的逆向定位三步、四级止血和止血后四项必做复核，再用一棵边界清晰的三层判别树接住慢节点排查，最后用五类典型故障复盘、五个必须配置告警的主机侧指标和三个高频反例，为整个 RDMA 与高性能网络专栏画上完整句号。

## 慢不是一种故障，是六种：先建差分基线，再把现象落到计数器

今天我和你分享的主题是：RDMA 故障定位——当千卡集群出现丢包、PFC storm、拥塞或者慢节点拖后腿时，我们该怎么把没有报错的「慢」一步步拆解并精准定界。

在上一篇文章 [[云原生/RDMA与高性能网络/06 RDMA 性能调优——MTU、GID、QP 与内核参数|RDMA 性能调优]] 中，我们解决的是「硬件和链路本身都健康，只是配置没达到理论上限」的问题。

而在真实生产环境里，还有另一半更棘手的工单，它们往往长着下面这副几乎没有任何线索的面孔。

一个千卡规模、400 Gbit/s InfiniBand 互联的集群上跑着三百亿参数模型训练，连续三天 step time 从 `1.9` 秒慢慢爬升到了 `2.3` 秒，涨幅接近两成。

作业没有崩溃重启，GPU 没有报出任何 XID，NCCL 日志里干干净净，`dmesg` 毫无波澜。

整个监控大盘上唯一异常的数字，只有 GPU 利用率从 `96%` 掉到了 `78%`，跨机网络吞吐从 `380 Gb/s` 滑落到了 `310 Gb/s`。

你是不是觉得无从下手？所有人直觉都觉得「肯定哪台节点出毛病了」，却没有任何一条日志告诉你该去登录哪台机器、看哪个组件。

之所以会这样，是因为 **RDMA 协议的可靠语义把底层硬件与流控故障层层吞没，并在逐级翻译中把所有错误码都消耗成了上层可接受的「变慢」。**

我们来逐个看一眼这种静默翻译是怎么发生的：链路丢包触发了可靠连接（RC）的硬件自动重传，只要重传最终成功就不会向应用抛错，代价是这段时间发不出新数据。

缓冲吃紧触发了 PFC 暂停帧，链路确实不丢包了，代价是发送端干瞪眼等待信用（credit）。

网卡或光模块劣化协商到一半速率时，端口逻辑状态 `state` 依然稳稳停在 `4`（Active），代价只是带宽减半。

哪怕 GPUDirect 没生效让数据绕主机内存走了一圈，程序也能照常把梯度算完，代价只是平白多吃了一笔 PCIe 与内存带宽。

四种截然不同的底层故障，在训练框架眼里看起来全都是同一句话——「这一版比上周慢了」。

如果你只盯着症状去分诊，比如看到吞吐跌了就去调 ECN 门限、看到超时了就去加 `NCCL_IB_TIMEOUT`，动作虽然便宜，却往往只是修改了反馈参数而放过了真正病根。

一旦根因没除掉，这类故障很快会在更大面积的机架上卷土重来。

想破局，唯一的办法就是放弃「按症状猜原因」，改成「按故障发生的位置分段取证」。

把「训练变慢」沿着数据路径拆开，总共可以分成互斥性很好、各自拥有独立证据链的六类分段：链路层丢包、拥塞、PFC 反噬、硬件降级、软件路径退化以及上层调度。

这六类分段之间还有两条极其关键的经验规律。

第一条是物理层错误会伪造拥塞证据：一旦某条光链路出现持续符号错误（`SymbolErrorCounter`），硬件重传就一定跟着拉高发送等待 `PortXmitWait`，所以取证顺序永远必须先把物理层排除干净。

第二条是先区分「稳态偏移」还是「瞬态事件」：硬件降级和软件路径退化属于稳态偏移，计数器往往一动不动，只是基准吞吐整体往下平移了一截；而丢包、拥塞和 PFC 反噬属于瞬态事件，表现为计数器斜率突然抬头。

下面这张流程图把六类分段的先后排查顺序和物理层污染隔离关系画了出来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["训练变慢，但日志没有任何错误码"] --> P1["第一步：排除物理层污染<br/>symbol_error / link_downed / crc_errors"]
    P1 -->|"持续增长"| R1["判定为链路层丢包<br/>换线、换模块、查 FEC"]
    P1 -->|"干净"| P2["第二步：检查发送等待<br/>PortXmitWait / port_xmit_wait"]
    P2 -->|"增量抬升"| R2["再看丢弃区分成因<br/>丢弃同涨 = 缓冲不足<br/>丢弃不动 = 纯等待反压"]
    P2 -->|"平稳"| P3["第三步：检查丢弃与协商参数<br/>discards / Rate / active_width"]
    P3 -->|"丢弃在涨"| R3["排查交换机 buffer / ACL / MTU"]
    P3 -->|"全干净但吞吐偏低"| R4["第四步：排查软件路径退化<br/>GDRDMA / GID / QP / MTU"]
    R1 --> P5["交叉核对：rank 拓扑与 rail 归属"]
    R2 --> P5
    R3 --> P5
    R4 --> P5
    P5 --> R5["若仅单 rank 落后且网卡无异<br/>归因上层调度与跨 rail"]

    classDef s fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef p fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef r fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S s
    class P1,P2,P3,P5 p
    class R1,R2,R3,R4,R5 r
```

图 1 六类「慢」的分段排查顺序与物理层污染隔离逻辑

如上图所示，每一段都有明确对应的计数器出口，而且取证动作完全可以独立执行。

为了让你在值班排障时能直接对照查数，我把这六类分段在 InfiniBand 与 RoCE 双生态下该看的具体计数器、以及判别准则整理成了下面这张核心速查表。

| 故障分段 | 现场常见直觉描述 | IB 侧核心计数器（`perfquery` / sysfs） | RoCE 侧核心计数器（`ethtool -S` / sysfs） | 增量判据与口径提示 |
| :--- | :--- | :--- | :--- | :--- |
| 链路层丢包 | 怀疑网线或光模块坏了 | `SymbolErrorCounter`、`PortRcvErrors`、`LinkErrorRecoveryCounter`、`LinkDownedCounter`、`port_rcv_remote_physical_errors` | `rx_crc_errors_phy`、`rx_symbol_err_phy`、`link_down_events_phy`、`rx_discards_phy` | 稳定窗口内从零变为持续增长，符号错误需与链路翻转和 FEC 纠错一起读 |
| 拥塞 | 带宽跑不满或局部特别慢 | `PortXmitWait`、`PortXmitDiscards`、`--vlxmitcounters` | `port_xmit_wait`、`port_xmit_discards`、`tx_discards_phy` | `PortXmitWait` 单位是 tick 而非字节；等待抬升而错误计数不动 |
| PFC 反噬 | 链路没断但吞吐骤降 | 信用耗尽间接证据（`PortXmitWait` 信用部分 + 交换机流控计数） | `rx_prio[p]_pause`、`tx_prio[p]_pause`、`tx_prio[p]_pause_duration`、`rx_prio[p]_buf_discard` | `rx` 表示本端被暂停，`tx` 表示本端发暂停；pause 速率持续且与吞吐负相关 |
| 硬件降级 | 400G 网卡只跑出 200G | `ibstat` 的 `Rate`、`ibv_devinfo` 的 `active_speed` 与 `active_width` | `ethtool` 的 `Speed`、`active_speed`、`active_width` | 端口速率 = 每通道速率 × 通道数，低于器件标称且保持稳态 |
| 软件路径退化 | 配置看着全对却偏慢 | `active_mtu`、GID 表、`max_qp_wr`、GDRDMA 拓扑 | 同左，另加 `/sys/class/net/<dev>/ecn/` 开关状态 | 没有「出错」计数器，只有实测吞吐与理论上限之间的比例偏差 |
| 上层调度 | 同组只有一张卡拖后腿 | rank 间路径跳数、rail 归属、上联收敛比 | 同左 | 单个 rank 通信耗时显著偏高，但所在节点的网卡计数与同组无异 |

在真正动手读取这些计数器之前，你必须先建立一条雷打不动的铁律：**所有计数器判据只看同一观测窗口内的差分增量，绝不看开机以来的绝对值。**

为什么绝对值没有参考意义呢？原因有三点。

第一，网卡驱动加载、固件重载或端口复位时会直接把计数器清零，不同节点的开机时间根本不在一个起跑线上，重启过的节点看起来反而「最干净」。

第二，部分 32 位硬件计数器在高负载链路上运行几小时到几天就会发生回绕，归零重数，直接拿后值减前值会冒出荒谬的负数。

第三，很多错误计数在链路初始训练握手阶段本来就会产生一两次正常抖动，属于启动期噪声。

因此，正确的采集姿势是在观测窗口前后各打一次完整快照再做差分，并且尽量让同一个调度器在相同分钟内触发主机侧和交换机侧采样，把两侧时间戳统一起来。

如果在做差分时发现某项计数的后值小于前值，就必须立即结合 `link_downed` 与 `link_error_recovery` 的增量检查是不是发生了端口复位或 32 位回绕，并把那个异常窗口标记为不可用。

下面这段极简的差分检测逻辑展示了工程里怎么安全地把两次快照变成可靠增量：

```python
def safe_delta(prev_map, curr_map):
    # 若计数器回绕或端口复位清零，不伪造负数或假暴涨，显式标记 invalid
    deltas = {}
    reset_keys = {"link_downed", "link_error_recovery"}
    for name, curr in curr_map.items():
        if name not in prev_map:
            continue
        prev = prev_map[name]
        if curr < prev:
            deltas[name] = None  # 回绕或驱动清零，本窗口剔除
        else:
            deltas[name] = curr - prev
    retrained = any((deltas.get(k) or 0) > 0 for k in reset_keys)
    return deltas, retrained
```

这段不到 15 行的函数把最容易污染监控大盘的两个坑直接堵死了：只要出现 `curr < prev` 就返回 `None` 而不是负数，同时只要 `link_downed` 或 `link_error_recovery` 在窗口内动过，就会提醒你本次数据混入了链路重新训练过程。

顺带还要说清采样周期的问题。

大模型训练的集合通信并不是平稳匀速的流水，而是典型的脉冲式流量：一次 `AllReduce` 集中爆发几十毫秒到几秒，随后进入几秒钟的计算期，如此循环往复。

如果你只拉取 1 分钟粒度的监控平均值，集合通信尖峰里的暂停帧和丢弃就会被漫长的计算期彻底平均掉；反过来，1 秒粒度的毛刺又容易把正常突发误报成事故。

最实用的做法是按 step time 量级设置采样窗口，或者直接在作业侧记录每步开始与结束时间戳，事后把计数器增量跟「慢步」那几十秒精确对应起来。

至于怎么判定一个增量算不算异常，可以把计数器分成两类基线来看。

第一类是「零基线」指标，比如符号错误、链路翻转、远端物理错误、`VL15_dropped` 和 `out_of_buffer`。

只要在稳定业务窗口内出现持续增长，二话不说直接按异常处理，根本不需要纠结「涨到 10 还是涨到 100 才算多」。

第二类是「量级基线」指标，比如 `PortXmitWait`、pause 帧、ECN 标记和丢弃计数。

只要集群上有业务流量，这类数字本来就未必是零，此时你应该看三个相对参照：跟自己上周同一个作业的历史增量比、跟同一 rail 里承担同等流量的兄弟节点横向比、以及跟同窗口的吞吐利用率对照比。

而在所有采样动作里，有一条原则最容易在混乱的事故现场被忘掉：分段证据必须在故障还在发生的时候抓下来。

下面这段主机侧全量快照脚本，可以一口气把 IB 规范计数、硬件诊断计数、协商参数和以太网暂停帧全保存到同一个带时间戳的目录里，防止作业一重启、端口一复位，现场证据就被清空得干干净净：

```bash
#!/usr/bin/env bash
dev=mlx5_0; port=1
out=/var/tmp/rdma-snap-$(date +%s); mkdir -p "$out"

# 1. 端口性能计数器（IB 规范口径，RoCE 设备同样暴露）
for c in /sys/class/infiniband/$dev/ports/$port/counters/*; do
  printf '%s %s\n' "$(basename "$c")" "$(cat "$c")"
done > "$out/counters.txt"

# 2. 硬件诊断计数器（重传、CNP、out_of_buffer 等 RoCE 拥塞相关都在这里）
rdma statistic show link "$dev/$port" > "$out/hw_counters.txt" 2>/dev/null

# 3. 协商参数（速率、宽度、MTU、链路层类型，稳态偏移最先核对这里）
ibv_devinfo -d "$dev" -v > "$out/devinfo.txt"
ibstat "$dev" "$port" > "$out/ibstat.txt" 2>/dev/null

# 4. RoCE 侧：暂停帧与按优先级丢弃
ethtool -S "$(ls /sys/class/infiniband/$dev/device/net | head -1)" > "$out/ethtool.txt" 2>/dev/null
```

请留意第 1 步和第 2 步之间的分工：sysfs 下的 `counters/` 目录暴露的是规范级标准计数，而 `rdma statistic show link` 暴露的是网卡硬件级诊断计数（比如 RoCE 拥塞控制相关的 `np_*`、`rp_*` 以及缓冲耗尽 `out_of_buffer`）。

两者同时写入本地目录，隔一个观测窗口再执行第二次，你手里就握有了一套足以还原故障现场的时间差分档案。

## IB 五件套与 RoCE 三处入口：为什么 PortXmitWait 是拥塞的直接证据

有了差分采集的意识，接下来我们分别看一看 InfiniBand 和 RoCEv2 这两套生态下到底有哪些趁手的取证工具。

在 InfiniBand 生态里，运维体验最舒服的地方在于整张网共享同一个控制面：子网管理器（Subnet Manager，SM）通过管理数据报（MAD）能够把全网任意端口的性能管理属性读回来，因此你在一台管理节点上就能问遍全网。

常用的诊断链条由五件工具由近及远串联而成，它们各自负责回答「本机端口怎么样」「邻居链路怎么样」「端口计数怎么样」「整张网有没有毛病」和「拓扑有没有悄悄变」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    T1["ibstat<br/>本机端口状态与 Rate"] --> T2["ibv_devinfo -v<br/>active_speed / width / mtu / GID"]
    T2 --> T3["iblinkinfo<br/>全网邻居链路与降速过滤"]
    T3 --> T4["perfquery -x<br/>端口错误与 PortXmitWait"]
    T4 --> T5["ibdiagnet<br/>全网体检与 rail 校验"]
    T5 --> T6["ibnetdiscover<br/>拓扑缓存与周度 diff"]
    T4 -.->|"发现可疑端口"| SW["结合交换机侧计数<br/>与 RoCE 三处入口核验"]
    T6 -.->|"发现接线漂移"| SW

    classDef host fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fab fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef sw fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class T1,T2,T3,T4 host
    class T5,T6 fab
    class SW sw
```

图 2 InfiniBand 五件套诊断工具由近及远的取证协作链

从上图中可以看到，这条取证链的好处是每一步都能独立成立——哪怕你当下没有全网管理权限去跑 `ibdiagnet`，前四步也足以把绝大多数单点与链路问题揪出来。

第一站是 `ibstat`，它回答最基础也最容易被跳过的那个问题——本机端口此刻到底在以什么状态、什么速率和多宽的通道工作：

```bash
# 查看所有设备端口状态（注意 Rate 是端口总速率，不是单通道速率）
$ ibstat
# 只查看指定设备与端口，适合放进巡检脚本
$ ibstat mlx5_0 1
# 仅列出设备名，方便批量循环遍历
$ ibstat -l
```

读 `ibstat` 输出时重点抓三处细节。

首先，`State` 应当为 `Active` 且 `Physical state` 应当为 `LinkUp`；如果停在 `Init` 或 `Armed`，说明物理链路已经起来了但没进入可用状态，通常与 SM 配置或端口分区有关；如果 `Physical state` 在 `Polling` 与 `LinkUp` 之间反复横跳，则说明物理链路训练一直在失败重试。

其次，`Rate` 要与器件标称值逐台横向比对：400 Gb/s 的端口若显示 `Rate: 200`，200 Gb/s 的端口若显示 `Rate: 100`，那就根本不是「带宽跑不满」，而是实打实的硬件降级。

最后，再去 `ibv_devinfo -v` 里把 `active_speed`（每通道速率，单位 Gb/s）和 `active_width`（通道数）乘起来验证。

比如 400 Gb/s 对应的是 `4X` 乘以 `100` 或者 `8X` 乘以 `50`；如果看到 `4X` 配 `50`，那就是单通道速率掉档；如果看到 `2X` 配 `100`，那就是四根物理通道里断了两根。

把这两个字段合起来看，才不会把「速率对、宽度错」的半残端口误判成正常。

第二站 `iblinkinfo` 把视野从本机扩到全网每一条「节点—端口—对端」链路。

因为物理降级绝大多数时候都是静默发生的，把昨天存下的拓扑快照与今天做一次 `--diff`，比逐台 SSH 上去敲 `ibstat` 可靠得多：

```bash
# 只打印当前处于 Down 状态的端口，快速定位断链
$ iblinkinfo -d
# 一行输出一条链路，便于脚本过滤指定交换机
$ iblinkinfo -l | grep -i spine01
# 先保存基线缓存，再用 diff 找出「昨天正常、今天静默变了」的链路
$ ibnetdiscover --cache /var/tmp/fabric.baseline
$ iblinkinfo --diff /var/tmp/fabric.baseline
```

上面第三条命令里的 `fabric.baseline` 在日常运维里非常有用：哪怕某个端口没有真正断开、只是悄悄从 `4X` 降成了 `2X`，`--diff` 也会把它标红拎出来。

第三站就是全篇取证力度最强的 `perfquery`，它通过性能管理接口直接查询端口计数器：

```bash
# 读取本机端口的基础计数器（吞吐与粗粒度错误）
$ perfquery
# 读取扩展计数器（符号错误、链路翻转、链路错误恢复都在这里）
$ perfquery -x
# 指定 LID=32 并对全部端口聚合查询
$ perfquery -x -a 32
# 按虚拟通道（VL）查看发送等待，判断拥塞落在哪一条 VL 上
$ perfquery --vlxmitcounters 32 1
# 查看流控相关计数（信用更新与流控错误）
$ perfquery --flowctlcounters 32 1
```

需要特别记住一条操作红线：`perfquery` 提供了 `-r`（读完清零）和 `-R`（仅清零）两个参数，在故障现场千万不要随手带上它们，那等于亲手销毁了第一现场的计数证据；只有当你已经完整保存基线并明确要重开一个测试窗口时才考虑清零。

在 `perfquery -x` 吐出的一大组字段里，每一项都有非常具体的故障指向。

- `PortXmitData` 与 `PortRcvData` 计量单位是 `4` 字节；如果业务正在跑而它几乎不涨，说明流量压根没走这条物理口，赶快回头查路由、GID 或双上联主备配置。
- `PortXmitPkts` 与 `PortRcvPkts` 若暴涨而 Data 不涨，说明小包比例异常偏高，去核对 MTU 和消息尺寸分布。
- `PortXmitDiscards` 表示本端主动丢弃的包数，多半跟 VL 映射、分区策略或拥塞管理动作有关。
- `PortRcvErrors` 指向本端接收链路物理层受损；而 `PortRcvRemotePhysicalErrors` 记录的是带着 EBP 坏包分隔符的接收包，说明故障点在对端或更上游，你必须逆着路径往回查。
- `PortRcvSwitchRelayErrors` 说明交换机内部转发过程出了错，比较少见但一旦增长就非常严重，需要重点排查该交换机端口与固件。
- `SymbolErrorCounter` 是物理通道次要链路错误总数，往往是光模块或线缆劣化最早冒出来的苗头；如果它和 `LinkErrorRecoveryCounter` 同步增长，说明链路正在反复「抢救」训练；一旦 `LinkDownedCounter` 也开始上涨，就意味着链路真的断过并触发了超时重连。
- `LocalLinkIntegrityErrors` 指向本端接收完整性越限；`ExcessiveBufferOverrunErrors` 表示链路层缓冲被打爆，多半由两端速率失配或流控失效诱发；而 `VL15Dropped` 意味着管理报文（VL15）被丢弃，SM 控制面已经承受过高负载或出现配置异常。

而这一整组计数器里，最值得你反复打磨利用的，其实是 `PortXmitWait`。

按 InfiniBand 规范的定义，`PortXmitWait` 统计的是「端口明明有数据要发，但在整个 tick 周期内一个包都没发出去」的 tick 总数。

会导致这个现象的原因只有两个：要么是对端没有可用信用，要么是端口仲裁没选中它。

换句更直白的工程语言，**丢包只是故障发生后的结果，而 `PortXmitWait` 测量的是拥塞正在发生的过程——「想发却发不出去的时间」。**

正是因为过程比结果更接近根因，所以哪怕链路上一个包都没丢、报错数为零，`PortXmitWait` 也能提前把隐性拥塞揪出来。

不过，在实际解读它之前，你必须先躲开两个极易翻车的陷阱。

第一个陷阱是单位换算误区：规范只把 `PortXmitWait` 定义为 tick，而一个 tick 到底对应多少纳秒会随网卡型号与固件实现发生变化，千万不要把某篇旧博客里的换算公式硬编码进告警里；最稳妥的办法是不做时间换算，直接计算同一窗口内 `ΔPortXmitWait ÷ ΔPortXmitData` 的无量纲比值，用它和自己上周比、和同组节点横向比。

第二个陷阱是 `CapMask` 恒零陷阱：在 InfiniBand 规范里，`PortXmitWait` 属于可选实现能力，`perfquery` 源码会先检查端口的 `CapMask` 能力位是否置位，一旦硬件或固件压根没实现这个计数器，工具就会显式忽略它并恒定返回 `0`。

所以当你看到整座集群所有端口的 `PortXmitWait` 全是零时，第一反应绝不应该是「太好了，我们零拥塞」，而是先确认该设备的能力位确实开启了这项计数。

第四站与第五站分别是 `ibdiagnet` 和 `ibnetdiscover`。

`ibdiagnet` 相当于把拓扑发现、端口计数扫描、速率宽度校验、路由连通性检查与 SM 配置审计打包成一次全网体检。

需要注意的是，它在不同版本之间的选项差别不小：老版本常用 `-r`（扩展检查）、`-pm`（采性能计数）、`-pc`（对比计数）、`-o`（输出目录）、`-lw`/`-ls`（期望宽度和速率）等短选项；新版本 `IBUtils2` 下的 `ibdiagnet2` 则改用长选项，结果默认落在 `/var/tmp/ibdiagnet2/` 目录下，里面包含日志 `ibdiagnet2.log`、拓扑数据库 `ibdiagnet2.db_csv` 和端口计数快照 `ibdiagnet2.pm`。

动手之前先跑一次 `ibdiagnet -h` 确认本机装的是哪一版，比死记命令省事得多。

其中非常实用的一项能力是 `--rail_validation`，它会生成 `ibdiagnet2.rails`，逐条核验每块 HCA 在服务器内的 PCIe 地址和它连接的机架顶交换机是不是满足 rail 优化约束，一眼抓出接错线的端口。

不过要牢记它的负载代价：在千卡以上规模执行全网扫描会产生相当可观的 MAD 管理流量并短暂拉高交换机管理 CPU，线上体检应当挑低峰时间窗执行，或者用 `--scope` 把范围收窄到可疑机架。

至于 `ibnetdiscover`，除了配合 `--cache`、`--load-cache` 和 `--diff`/`--diffcheck` 做每周拓扑防漂移巡检外，还支持 `-l`（仅列连接节点）、`-p`（端口报告）、`-f`（含 VL 能力的完整信息）、`-H`（只看主机 HCA）、`-S`（只看交换机）以及 `-m`（最大跳数）。

看完了 IB 生态的统一管理面，我们再切到 RoCEv2 生态。

因为 RoCE 跑在以太网上，它的诊断入口天然分裂成了主机以太网统计、主机 QoS/ECN 参数以及交换机侧队列计数三个地方，任何一次可靠判断往往都要把两端证据拼在一起看（另外，抓包层面 IB 无法用 `tcpdump`，而 RoCEv2 虽然能看到 UDP `4791` 端口外层包，但也只看得到受限的封装特征，核心诊断依然靠计数器）。

主机侧的第一处入口是 `ethtool -S <dev>` 和 `ethtool -a <dev>`：

```bash
# 查看按优先级统计的暂停帧（rx = 被上游按住，tx = 向下游发暂停）
$ ethtool -S eth0 | grep -E 'pause'
# 查看链路级暂停功能是否开启以及协商结果（配置视图，非运行计数）
$ ethtool -a eth0
# 查看无损优先级队列是否出现缓冲丢弃
$ ethtool -S eth0 | grep -E 'prio.*(discard|buf)'
```

读这三条输出时一定要分清方向和真伪。

方向上，`rx_prio[p]_pause` 增长说明本端正在被上游交换机按住停发，`tx_prio[p]_pause` 增长说明本端正在向下游发暂停帧施压；至于链路级 802.3x 全局暂停，则对应 `rx_pause_ctrl_phy` 与 `tx_pause_ctrl_phy`。

真伪上，千万别把 `ethtool -a` 当成生效证据——`ethtool -a` 只打印协商配置意图，现场经常出现 `TX: on RX: on` 看着一切正常，可低头一看 `ethtool -S`，发现 `tx_prio0_pause` 在涨而真正跑 RDMA 流量的 `tx_prio3_pause` 却一直是零，原因就是优先级映射写偏了，暂停帧打在了空队列里。

第二处入口是查看主机侧 QoS 与 DCQCN 落地的 `mlnx_qos` 与 sysfs 目录。

不带参数执行 `mlnx_qos -i eth0` 会打印完整的 PFC 优先级位图、trust 模式（PCP 或 DSCP）以及 `DSCP → 优先级 → TC` 映射表；若需要调整某台机器与交换机保持一致，典型命令形态如下（具体优先级与 DSCP 编号以所在集群规划和厂商文档为准）：

```bash
$ mlnx_qos -i eth0
$ mlnx_qos -i eth0 --pfc 0,0,0,1,0,0,0,0
$ mlnx_qos -i eth0 --trust dscp
$ mlnx_qos -i eth0 --dscp2prio set,26,3
```

而主机侧的 DCQCN 开关则藏在 `/sys/class/net/<dev>/ecn/` 目录下，反应点（RP）和通知点（NP）按优先级分开存放，不同驱动版本的文件名会有差异，写自动化脚本前务必先 `ls` 和 `cat` 确认。

第三处入口在交换机侧，它是定位「谁发了暂停、哪条队列真满了」的决定性一半证据。

不同厂商的 CLI 语法略有差异，但都提供按端口、按优先级的 PFC 与 ECN 计数，例如公开文档中的三类常见参照命令：

```bash
# Dell EMC SmartFabric OS10：查看指定端口 PFC 协商状态与按 CoS 收发帧数
show interface ethernet 1/1/14 priority-flow-control details

# Arista EOS：查看全局各端口 PFC 收发计数
show priority-flow-control counters

# NVIDIA Onyx：按优先级查看 PFC 计数与 DCB 状态
show interfaces ethernet counters pfc prio all
show dcb priority-flow-control
```

除了 PFC 计数，交换机侧还要同步盯住另外两处：一处是出口队列水位或缓冲占用，它决定了「是不是真的没缓冲了」；另一处是 QoS/WRED 统计里的 ECN CE 标记计数，它回答了「拥塞发生时交换机到底有没有给端侧发降速信号」。

拿到主机与交换机两侧计数之后，千万别信「我已经下发了 ECN 配置」这句话——配置只是意图，计数器才是事实。

你要沿着「打标 → 生成 CNP → 处理 CNP」把四个象限依次核对清楚：

- 第一象限：交换机 CE 标记（或 `np_ecn_marked_roce_packets`）不涨而丢弃在涨，说明交换机根本没在打标，重点查 WRED/ECN 开关、门限是否过高以及 DSCP 队列映射。
- 第二象限：CE 标记在涨而 `np_cnp_sent` 不涨，说明接收端没有生成 CNP，重点查 `/sys/class/net/<dev>/ecn/roce_np/` 使能位、优先级映射以及 CNP 报文有没有半路被丢。
- 第三象限：`np_cnp_sent` 在涨而发送端 `rp_cnp_handled` 不涨、反倒是 `rp_cnp_ignored` 猛涨，说明发送端收到了 CNP 却拒绝处理，重点查 RP 使能位与 CNP 流量类识别。
- 第四象限：四个计数都在健康增长，业务却依然变慢，说明拥塞控制环路本身已经在正常工作，问题不在拥塞控制失效，而应该立即转向后面的判别树排查 incast、跨 rail 与上层调度。

## PFC storm 的定位与四级止血：逆着反压找源头，绝不靠盲关 PFC 掩盖问题

在所有跨节点 RDMA 事故里，最能瞬间把整个机架甚至半个集群吞吐归零的，就是 PFC storm（优先级流控风暴）。

它的典型案发现场非常具有迷惑性：某个训练作业在十分钟内吞吐从满速跌到贴近地板，作业日志里没有一条 NCCL 超时报错，GPU 也没有任何 XID 报警。

与此同时，涉事机架的交换机 CPU 占用率从个位数猛蹿到四成以上，好几个端口的 PFC 帧以每秒数万帧的速度疯涨，受影响节点的 `ethtool -S` 里 `rx_prio3_pause` 狂飙而发送字节几乎纹丝不动。

等团队终于想起去查 PFC 时，往往已经白白烧掉了四十分钟的千卡算力。

识别是不是真正的 PFC storm 而不只是普通瞬时拥塞，要同时核对四个特征：第一是暂停帧速率从偶发脉冲变成每秒数万帧的持续洪峰；第二是某一无损优先级长期处于暂停状态，`tx_prio[p]_pause_duration` 长时间非零；第三是业务吞吐塌方且 `PortXmitWait` 飙升，但 `SymbolErrorCounter` 和物理丢包计数却干干净净全是零；第四是部分平台上的交换机控制面 CPU 利用率跟着明显抬升（因为大量 PFC 帧涌入触发了 CPU 路径处理）。

在这四条里，第二条和第三条的组合最有诊断力——「链路零误码零丢包，但某一无损优先级永久停摆」。

关于 PFC、ECN 和 DCQCN 的原理细节，我们已经在 [[云原生/RDMA与高性能网络/03 RoCEv2 无损网络——PFC、ECN 与 DCQCN|RoCEv2 无损网络]] 中讲透了，这里我们只专注应急现场怎么用最短路径把源头揪出来并稳稳止血。

**定位 PFC storm 的顺序必须刻意反着直觉走：先找「谁在发暂停」，再查「缓冲为什么满」，最后判「暂停有没有扩散成环」。**

如果一上来先查哪个节点跑得慢，你一定会迷失在反压的下游，因为被按住最惨的节点往往只是无辜的受害者。

第一步必须逆着数据流往上追：先在主机侧用 `ethtool -S eth0 | grep -E 'prio[0-9]+_pause'` 确认是哪一个优先级在收暂停帧，再把整个机架的主机计数拉出来排序。

需要注意的是，主机侧发暂停最多的那几台通常依然不是问题源，它们只是恰好站在了上联拥塞的下方；你必须一路跳到交换机上按端口排序 `Tx PFC` 帧计数与出口队列水位，直到手里攥住一个精确坐标——「哪一台交换机、哪一个端口、哪一个优先级」。

拿到这个坐标后，第二步才去判断「缓冲区到底为什么会满」。

这背后的成因只有两种，但它们的处置方向完全相反。

第一种成因是 incast（多打一汇聚拥塞），多条链路同时灌向同一个出口，瞬时入向速率超过出口能力导致毫秒级溢出；它的特征是与集合通信阶段强绑定，队列水位呈冲顶又快速回落的尖峰脉冲，集中在少数承担汇聚的出口，一旦把并发 rank 分散到不同 rail 就会明显缓解。

第二种成因是真实链路瓶颈，多半源于某条上联端口悄悄降速或长期收敛比超标；它的特征是与训练阶段无关、全天持续存在，队列水位像一块平直的平台死死贴着门限，调整 rank 摆放基本无效，必须修掉那条瓶颈链路或交换机端口。

第三步则是判断单点反压有没有沿着共享队列蔓延成暂停扩散与依赖死锁。

你不需要物理二层环路就能触发 PFC 死锁——只要上下游多条链路共享同一个出口队列并形成队列依赖环，A 暂停 B、B 队列满后暂停 C、C 又反过来暂停 A，暂停帧就会沿着依赖环无限续期，最终锁死一大片与原始故障点毫不相干的作业。

判断扩散程度主要看三件事：被暂停的端口数量是不是在持续增多、是否存在互为上下游且同时处于暂停状态的端口对、以及单次暂停持续时间是不是已经远超集合通信毫秒至百毫秒级的正常突发（持续数秒就绝对属于异常）。

我把这三步逆向定位决策流画成了下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["吞吐突然塌方，无误码无丢包"] --> B["采集主机 rx/tx prio pause 与交换机 PFC 计数"]
    B --> C{"是否已锁定具体<br/>交换机 / 端口 / 优先级？"}
    C -->|"否"| C1["逆着反压上游继续逐跳查<br/>Tx PFC 最高的端口"]
    C1 --> C
    C -->|"是"| D{"观察该端口队列水位形态"}
    D -->|"尖峰脉冲，随集合通信出现"| D1["判定为 incast<br/>降瞬时并发 / 调 rail / 补 headroom"]
    D -->|"平台高位，全天贴着门限"| D2["判定为真实瓶颈<br/>修降速链路 / 查上联收敛"]
    D1 --> E{"被暂停端口数量是否仍在扩大？"}
    D2 --> E
    E -->|"否"| E1["单点反压<br/>按低等级手段逐项止血"]
    E -->|"是"| F{"是否存在互为上下游的暂停环？"}
    F -->|"否"| F1["局部扩散<br/>收窄 ECN 门限并隔离热点端口"]
    F -->|"是"| F2["队列依赖死锁<br/>依赖 watchdog 断环隔离"]

    classDef a fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef q fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef r fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A a
    class B,C,D,E,F q
    class C1,D1,D2,E1,F1,F2 r
```

图 3 PFC storm 三步逆向定位与扩散判定流程

从上图中不难看出，只有当存在互为上下游的队列依赖环时，单点拥塞才会升级为全网死锁。

需要明确的是，PFC watchdog 的定位永远是断环隔离而非治愈根因——开启它的前提，就是你已经接受在极端死锁下牺牲单个异常端口来保住整张网不被拖垮。

当我们需要立即止血时，千万不要不管三七二十一直接去关 PFC，而是按「改变了什么设计假设」由浅入深分成四级推进，并且严守一条纪律：**每动一级只改一处参数，改完立刻重采一轮完全相同的计数器验证效果。**

1. 一级止血是调大交换机无损队列缓冲与 headroom：影响面局限于单台交换机，不改变协议行为，分钟级生效；不过代价是挤占了同一块共享缓冲池，其他有损队列会更容易丢包，排队延迟也会跟着上升。
2. 二级止血是收窄 ECN 标记门限：让交换机更早向端侧打标发出降速信号，把拥塞压力拦截在触发 PFC 之前；代价是门限压得太低会引起过度降速，训练吞吐会下降一截，尽管尾延迟有所改善。
3. 三级止血是隔离故障链路或问题端口：借助冗余路径把流量切走，直接摘除源头；代价是失去了路径冗余，剩余正常链路的负载会被抬高。
4. 四级止血才是关闭 PFC、放弃无损假设：影响整个二层域且立即生效，卡死确实会瞬间消失，但拥塞时队列会直接丢包，迫使 RDMA 传输层全面退回重传，长尾与超时风险陡增，只能当作前三级空间耗尽后的最后手段。

调整这三类参数时也要始终看清它们的双向取舍：无损缓冲调大了挤占共享池并抬高延迟，调小了更容易打爆触发 PFC；ECN 门限调大了端侧降速太晚只能硬扛 PFC，调小了过度限速压低训练效率；PFC watchdog 检测时间调大了死锁蔓延面积变大，调小了又容易把正常突发反压误判并频繁误杀端口。

而且，止血成功绝对不代表这场事故已经结束。

事后必须逐项做完四件收尾工作：第一，把「缓冲为什么会满」的根因解释到机制层（到底是某条链路降速还是某组并发接线失配）；第二，重新审计应急时临时动过的缓冲、ECN 与 watchdog 门限——这是最容易被跳过的一步，如果不核对恢复，集群里很快就会攒出一批相互矛盾的「补丁参数」，在下一次扩容或高峰时引爆更大的风暴；第三，界定清楚这次风暴的影响边界为什么停在这几个机架，确认隔离防线是否可靠；第四，结合 [[云原生/AI算力集群工程/10 断点续训与故障演练|断点续训与故障演练]] 在测试窗口复现同等并发流量，验证不再触发 storm 或能在 watchdog 检测窗内干脆隔离。

## 三层判别树与慢节点定位：把零散计数器串成无误差的分流链

前面三节把分段、工具、计数器和 PFC storm 都拆得很细了，现在我们需要把这些零件组装成一棵你在凌晨三点值班也能照着一步步走下去的三层判别树。

这棵树的设计原则非常克制：每一步只用取证成本最低的那一两个计数器做分流，绝不一上来就要求全网数据。

先看第一层：只盯物理层错误计数，包括 `SymbolErrorCounter`、`LinkDownedCounter`、`PortRcvErrors` 以及 RoCE 侧的 `rx_crc_errors_phy`、`rx_symbol_err_phy` 和 `link_down_events_phy`。

这里三个数必须合起来读：只有符号错误在慢涨，说明链路还在靠纠错硬撑，属于早期劣化，可以安排计划内更换；符号错误和 `LinkErrorRecoveryCounter` 同步上涨，说明链路在反复重训练恢复，业务会持续抖动；一旦 `LinkDownedCounter` 也上涨，就证明链路真正中断过并可能把 QP 打入错误状态。

此外还要留意 RoCE 侧一个容易看花眼的指标 `rx_discards_phy`：它统计的是物理层丢弃，既可能来自 FCS 错帧，也可能来自缓冲不够，所以如果只有 `rx_discards_phy` 在涨而 CRC 不动，千万别急着换线，而应该往下放行进入缓冲排查。

确认第一层干干净净之后，再进入第二层：同时读取 `PortXmitWait` 和丢弃计数（`PortXmitDiscards` / `rx_discards_phy`）的组合形态。

第一种组合是 `PortXmitWait` 持续增长而丢弃不涨，这是纯拥塞最典型的指纹——发送端想发却没信用或仲裁没选中，数据一直憋在队列里还没到丢包地步，此时你需要沿路径逐跳比对上游每一跳的等待与队列水位，锁住真正的拥塞点。

第二种组合是等待与丢弃双双上涨，判定为缓冲不足型拥塞，直接指向无损队列 headroom 与 ECN 门限。

第三种组合是等待不涨而丢弃在涨，说明发送端根本没收到反压，包是在半路直接被丢掉的，嫌疑立刻锁定三处：交换机缓冲配置、ACL 策略丢包或者路径 MTU 不匹配。

怎么在三分钟内把这三者区分开呢？方法简单到极致——把测试消息尺寸从几百字节逐步拉大到几 MB：如果小于某个尺寸一直正常、超过某字节突然崩掉，就是路径上有一跳 MTU 不匹配（RDMA 传输层不分片）；如果从小到大都随拥塞波动，就是缓冲配置；如果只针对特定源 IP 或 DSCP 稳定丢包，就是 ACL 或路由策略。

等到物理误码、等待与丢弃全部干净，才进入第三层：核对实测吞吐占比与拓扑归属。

这一层没有「出错」计数器，只有「实测吞吐 ÷ 理论上限」的算账比值。

如果按字节折算的单链路或集合通信吞吐没达到预期比例，判定为软件路径退化，直接切回 [[云原生/RDMA与高性能网络/06 RDMA 性能调优——MTU、GID、QP 与内核参数|06 RDMA 性能调优]] 依次检查 `active_mtu`、GID Index、QP 深度、`GDRDMA` 和 NUMA；如果链路能力已经吃满但整体训练依然慢，则归入上层调度与并行策略，去查跨 rail、上联收敛和 TP/PP/DP 通信放大倍数。

下面这张决策树把这三层分流逻辑完整呈现了出来，你可以直接存作现场排查路线图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["带宽不达标 / 训练明显变慢"] --> L1{"第一层：物理层有持续误码吗？<br/>symbol_error / link_downed / crc_errors"}
    L1 -->|"是"| A1["物理层故障<br/>换线换模块换端口，核对 FEC 与速率"]
    L1 -->|"否（全零或一次性噪声）"| L2A{"第二层：PortXmitWait 差分在涨吗？"}
    L2A -->|"涨，丢弃不涨"| B1["纯拥塞<br/>沿路径查 incast、rail 收敛与对端信用"]
    L2A -->|"涨，丢弃也涨"| B2["缓冲不足型拥塞<br/>查无损队列 headroom 与 ECN 门限"]
    L2A -->|"不涨"| L2B{"丢弃计数在涨吗？<br/>PortXmitDiscards / rx_discards_phy"}
    L2B -->|"是"| B3["途中策略/配置丢弃<br/>测消息尺寸区分缓冲、ACL 与 MTU"]
    L2B -->|"否"| L3{"第三层：链路理论能力用满了吗？"}
    L3 -->|"未满"| C1["软件路径退化<br/>查 GDRDMA、GID、QP 深度、MTU 与 NUMA"]
    L3 -->|"已满但训练慢"| C2["上层调度与并行策略<br/>查跨 rail 摆放与通信量放大"]

    classDef s fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef l fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef endn fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S s
    class L1,L2A,L2B,L3 l
    class A1,B1,B2,B3,C1,C2 endn
```

图 4 RDMA 故障定位三层判别树（物理层 → 等待与丢弃 → 软件路径与调度）

从上图中不难看出，**这棵判别树是一台高效率的分流工具，而不是万能的因果证明。**

使用它时一定要清醒记住三个边界：第一，多类故障完全可以同时叠加发生，比如某台交换机端口降速诱发了相邻端口拥塞，拥塞又拉起了 PFC，这时必须先修好第一层物理或降速问题，再把整棵树重走一遍。

第二，物理层误码会引发重传并拉高 `PortXmitWait`，这是第一层永远排在最前面的唯一原因。

第三，判别树读的只是网络计数器，读不到训练算法本身，如果并行策略把通信量放大了三倍，整张网络全是绿灯，作业照样会慢。

在千卡集群里，这棵判别树最常派上用场的具体对象之一，就是定位「慢节点（Straggler）」。

除了 GPU 侧的时钟降频、ECC 报错和 XID 异常（这部分见 [[云原生/AI算力集群工程/08 xPU 可观测——DCGM、XID 与慢节点检测|xPU 可观测与慢节点检测]]）之外，一个慢节点在网络侧往往会露出四个极具辨识度的马脚。

第一，它所在网卡的 `PortXmitWait`、`port_xmit_discards` 或 `rx_prio[p]_buf_discard` 增量显著高于同组节点——整网拥塞是所有节点一起抬升，慢节点是只有它鹤立鸡群。

第二，它到同组其他 rank 的路径跳数或上联收敛比异常，用 `ibtracert` 或拓扑缓存即可核对。

第三，它的协商参数 `Rate`、`active_width` 或 `active_mtu` 和同批次兄弟节点不一致。

第四，框架或 `all_reduce_perf` 分组测出的 per-rank 通信耗时明显集中在少数几对 rank pair 上。

下面这张排查路径图按取证成本由低到高，给出了快速摘出网络侧慢节点的标准步骤。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["某 rank 通信耗时显著高于同组"] --> C1["核对该节点网卡差分计数<br/>perfquery -x / ethtool -S / rdma statistic"]
    C1 --> Q1{"等待或丢弃显著高于同组？"}
    Q1 -->|"是"| R1["本节点或其上联端口为热点<br/>顺链路查对应交换机端口"]
    Q1 -->|"否"| C2["横向比对协商参数<br/>Rate / active_width / active_mtu / GID"]
    C2 --> Q2{"与同批节点一致？"}
    Q2 -->|"否"| R2["硬件降级或配置漂移<br/>换线换模块或修正漂移配置"]
    Q2 -->|"是"| C3["核对路径与 rail 归属<br/>ibtracert / 拓扑缓存 / rail_validation"]
    C3 --> Q3{"是否跨 rail 或经过收敛上联？"}
    Q3 -->|"是"| R3["上层调度或接线错误<br/>调整 rank 摆放或修复布线"]
    Q3 -->|"否"| R4["网络侧嫌疑排除<br/>转查 GPU XID/降频与并行策略"]

    classDef s fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef c fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef r fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S s
    class C1,C2,C3,Q1,Q2,Q3 c
    class R1,R2,R3,R4 r
```

图 5 慢节点（Straggler）在网络侧的逐层排查路径

如上图所示，哪怕你当下没有交换机登录权限，单靠主机侧的计数对比、协商参数横向校验和路径追踪，也足以把绝大多数网络侧慢节点准确筛出来，再决定要不要交由 [[云原生/AI算力集群工程/09 稳定性治理——掉卡、坏节点与自愈|稳定性治理与坏节点隔离]] 摘除节点。

## 五类典型故障复盘、五个必配告警与三个排查反例

方法论讲得再透，也得放到真实故障案例里过一遍火。

下面这五类故障是在大规模训练集群里出镜率最高的「常客」，每一类我都按「现象、取证、根因、处置、防复发」完整走一遍。

读完你会发现一个很有意思的共同点：**这五类高频故障几乎都不是器件彻底烧坏了，而是某两处配置或预期之间出现了不自洽的错位。**

第一类是单个节点网卡静默降速。

现象是某一台节点的网络吞吐只有同组的一半甚至四分之一，训练整体被拉慢却没有任何报错，重启作业后依然如此。

取证时直接把这台节点的 `ibstat` `Rate` 和 `ibv_devinfo -v` 里的 `active_speed`、`active_width` 拉出来跟同型号邻居比对——单看一台机器 `Rate: 200` 很容易走神忽略，只有跟邻居的 `Rate: 400` 并排一放，`4X` 掉成 `2X` 的真相才会立刻原形毕露，再上交换机确认对端端口协商速率同样偏低。

根因通常落在光模块老化、线缆弯折、连接器端面污染或者固件与模块兼容问题上；处置时必须坚持「换线、换端口、换模块」每次只换一个变量并立刻复测 `Rate`，定位到具体坏件后再固化；防复发则要把 `Rate` 与 `active_width` 标称比对纳入每日巡检，并配合 `iblinkinfo --diff` 做周度拓扑差异核验。

第二类是 PFC 优先级配置不一致导致的单向丢包。

现象是一条链路上一个方向风平浪静，另一个方向却出现大量重传与通信超时，而且主机和交换机两侧都看不到任何物理层误码。

取证要把整条路径上主机侧的 `mlnx_qos -i` 位图、交换机端口 PFC 使能与优先级位图，以及 `DSCP → 优先级 → TC` 整条映射链逐跳摆出来比对——典型证据是一端 `tx_prio[p]_pause` 在疯狂上涨，另一端对应优先级的 `rx_prio[p]_pause` 却是零。

根因往往是「两边看起来都开了 PFC」，但实际作用的优先级编号差了一位，暂停帧发在了没有承载 RDMA 流量的空队列里，在拥塞发生时被白白忽略。

处置是以业务真实的 DSCP 标记为唯一基准，把主机、交换机和 CNP 三处映射一次统一，先验单向再验反向；防复发则是把配置模板化，并在新节点上线检查里固化「对端必须能实际收到对应优先级 PFC 帧」的验收项。

第三类是交换机缓冲分配不足导致的 incast 丢包。

现象是每到集合通信的特定汇聚阶段，`PortXmitWait` 和丢弃计数就同步抬头，训练作业勉强能跑完，但 step time 抖动剧烈。

取证重点盯住交换机出口队列水位峰值、`PortXmitDiscards`、`rx_prio[p]_buf_discard` 以及 ECN 标记增量。

根因通常是无损队列的缓冲与 headroom 给小了，或者 ECN 标记门限高于实际可用的 headroom，导致端侧还来不及收到降速信号，队列就已经溢出了。

处置应当先调紧 ECN 门限让端侧更早降速，再结合流量模型重算 headroom 并分散同出口的瞬时并发；防复发则是把「集合通信阶段的队列水位峰值」纳入容量评审，并在每次扩缩容之后重新核算缓冲分配。

第四类是 GID 选错导致的跨子网静默不通。

现象是节点内、同机柜二层通信毫无问题，一旦扩到跨机柜、跨子网的 rank 之间建连就卡死超时，NCCL 只报连接超时。

取证直接用 `ibv_devinfo -v` 和 `show_gids` 查看 GID 表，确认 QP 实际选中的索引是不是落在了 `v1`、`fe80::` 链路本地条目或者错绑到非业务网卡上。

根因多半是多网卡、多 VLAN 调整引发了索引顺序漂移，或者模板里写死了一个只能在本地子网使用的条目。

处置上固定使用可路由的 RoCEv2 IPv4 映射条目并在容器内用动态探测脚本替代写死索引，验证时用 `ib_write_bw -x` 交叉核对；防复发则依靠把「GID 索引与业务网卡绑定校验」写进上线检查清单。

第五类是 MTU 不匹配导致的小包通、大包崩。

现象是 `ib_write_bw` 测小尺寸消息很漂亮，一拉到大消息吞吐就只剩零头，RoCE 下还会伴随大量超时重传。

取证只需沿路径逐跳核对 RDMA `active_mtu`、主机以太网接口 MTU 和交换机最大帧长，再用 `ping -M do -s` 从大到小阶梯探测即可定位卡住的那一跳。

根因是路径上某一跳的接口 MTU 小于实际报文长度，而 RDMA 传输层不做分片，超长报文会被直接丢弃。

处置上把主机接口、交换机端口和容器网络（含封装开销预留）的 MTU 一次统一；防复发则是在每次新增交换机、调整 VLAN 等拓扑变更后重新跑一遍路径 MTU 验收。

复盘完这五类故障，我们再把视线拉回日常监控防线：到底哪些指标必须接进告警系统，才不至于每次都在业务受损后才被动救火？

选告警指标的原则从来不是「能采到多少」，而是「漏掉它会不会直接产生盲区」。

下面这五个核心指标，**全部都可以从主机侧 sysfs 或网卡统计直接采集，不需要提前获取交换机管理权限**，并且建议采用同组横向比对和历史趋势比对，而不是容易误报的全局静态死阈值。

| 必配告警指标 | 采集来源 | 判据逻辑（横向与趋势为主） | 建议告警分级 |
| :--- | :--- | :--- | :--- |
| 链路状态与翻转 | `link_downed`、`link_down_events_phy`、端口状态 | 任一端口从 Active 变为 Down，或翻转计数在窗口内持续增长 | 端口 Down 为严重；翻转增长为警告 |
| 符号错误与 CRC | `symbol_error`、`SymbolErrorCounter`、`rx_crc_errors_phy`、`rx_symbol_err_phy` | 稳定业务窗口内持续增长，且显著高于同组端口 | 持续增长为警告；伴随链路翻转为严重 |
| 暂停帧速率 | `tx_prio[p]_pause` 速率、交换机端口 Tx PFC 帧速率 | 从偶发脉冲变为持续高值，或单一优先级长期非零 | 单端口持续为警告；多端口并发为严重 |
| ECN 标记率 | 交换机 CE 标记数与对应队列出向包数之比 | 高负载下标记率为零说明未打标；标记率与 PFC 同步暴涨说明控不住 | 拥塞无打标为警告；与 PFC 同涨为严重 |
| `PortXmitWait` 占比 | `ΔPortXmitWait ÷ ΔPortXmitData`（或 `port_xmit_wait`） | 与同组横向对比显著突出，或较自身历史基线持续抬升 | 局部突出为警告；伴随吞吐下跌为严重 |

把这五个指标配齐并切到「同组比较」策略后，在收尾前我们最后再拆穿三个在故障现场出现频率极高的反例操作，帮你把防踩坑底线守牢。

- 第一个反例是只盯着吞吐带宽、不看过程计数器。带宽是滞后结果，计数器才是先行过程：在业务吞吐肉眼可见下跌之前，`ΔPortXmitWait ÷ ΔPortXmitData` 的斜率早就先抬头了；在链路彻底 Down 掉之前的几个月里，`SymbolErrorCounter` 也早就开始一点点往上爬了。只给带宽配告警，永远只能在千卡作业已经慢下来之后才后知后觉。
- 第二个反例是一看到丢包计数增长就立刻申请换网卡。丢包是一个高度汇聚的终点指标，它完全可能来自对端光纤老化、中间交换机缓冲配置错误、ACL 拦截、MTU 不匹配甚至优先级映射偏位，直接停机换网卡不仅耗时费力，还大概率换完照样丢包。正确顺序永远是先走完三层判别树，确认丢包发生在哪一跳、属于哪一类。
- 第三个反例是遇到 PFC storm 第一反应就关掉 PFC。诚然，关掉之后反压消失，队列开始直接丢包，传输层重传吸收掉了卡死，监控面板看着像是「立刻恢复正常」了；可代价是你亲手拆掉了 RoCE 无损网络的前提地基，此后每一次集合通信突发都会演变成重传抖动和隐性超时，而且再也难以归因回当初那次图省事的操作。关 PFC 永远是走投无路的四级手段，用之前要确认前三级都已穷尽，用之后必须立刻排期治理根因。

## 总结

在今天这篇文章中，我为你详细讲解了 RDMA 线上故障定位的完整方法论，以及从差分计数取证、IB 五件套与 RoCE 三处入口、PFC storm 定位止血，一直到三层判别树、慢节点排查与五类典型故障复盘的工程路径。

回顾整套流程，最核心的其实只有三件能直接搬进值班手册的东西：**六类分段与差分计数基线、逆着反压追源头的 PFC storm 止血纪律，以及先排除物理层再分流拥塞与软件路径的三层判别树。**

这三件东西背后共同指向一个底层认知：因为 RDMA 会用硬件重传与流控暂停把底层故障消化成静默的「变慢」，排障能力的高低绝不取决于你背熟了多少条 CLI 命令，而取决于你能不能把模糊的体感延迟翻译成同时间窗、同组可比较的数字增量。

到这里，我们整个「RDMA 与高性能网络」专栏的 7 篇文章也就全部画上句号了。从第一篇解答大规模训练为什么必须绕过 TCP，到剖析 IB 与 RoCEv2 分野、无损机制、组网拓扑、GPUDirect 零拷贝，再到上一篇建立性能调优顺序与今天完成故障定位收束，这套从原理到一线排障的认知框架，能帮你把千卡集群的跨节点网络真正管稳。如果以后遇到「网络计数全部健康、但作业步时仍然飘高」的情况，不妨继续转向 [[云原生/AI算力集群工程/08 xPU 可观测——DCGM、XID 与慢节点检测|xPU 可观测与慢节点检测]]，顺着 GPU 计算栈、ECC、XID 与时钟降频继续往下深潜，把整条算力底座的最后一块拼图也补齐。

## 参考资料

1. InfiniBand Trade Association, *InfiniBand Architecture Specification*（端口性能计数器与流控信用语义）: https://www.infinibandta.org/ibta-specification/
2. Ramakrishnan K, Floyd S, Black D, *RFC 3168: The Addition of Explicit Congestion Notification (ECN) to IP* (2001): https://www.rfc-editor.org/rfc/rfc3168
3. IEEE 802.1 Data Center Bridging, *802.1Qbb: Priority-based Flow Control*: https://1.ieee802.org/dcb/802-1qbb/
4. Zhu Y, Eran H, Firestone D, et al., *Congestion Control for Large-Scale RDMA Deployments* (SIGCOMM '15): https://dl.acm.org/doi/10.1145/2785956.2787484
5. rdma-core, *perfquery(8)* / *ibstat(8)* / *iblinkinfo(8)* / *ibnetdiscover(8)* 手册: https://man.archlinux.org/man/perfquery.8.en
6. NVIDIA, *ibdiagnet InfiniBand Fabric Diagnostic Tool User Manual*: https://docs.nvidia.com/networking/display/ibdiagnet-infiniband-fabric-diagnostic-tool-user-manual-v2-19.19.pdf
7. NVIDIA, *DOCA Telemetry Service Guide — Priority Port Counters*: https://docs.nvidia.com/doca/archive/2-9-2-lts-ovs-update/doca+telemetry+service+guide/index.html
8. Dell EMC, *SmartFabric OS10 User Guide — `show interface priority-flow-control`*: https://dl.dell.com/topicspdf/dell-emc-smartfabric-os10_users-guide11_en-us.pdf
