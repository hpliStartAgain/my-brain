---
title: "02 OVS 的接口、端口、流表与 datapath"
date: 2026-12-16
tags: [网络, OpenStack, Linux, 故障排查, 性能优化]
keywords: [OVS, OpenFlow, datapath, megaflow, upcall, revalidator, recirculation, conntrack, ofproto/trace]
aliases: [OVS流表与datapath, Open vSwitch转发原理]
---

# 02 OVS 的接口、端口、流表与 datapath

**摘要：**

排查虚拟网络故障时，最容易让人怀疑人生的怪事莫过于两种：一种是流表里明明写着放行，流量却依然被丢弃；另一种是规则刚刚改完确认生效，旧的转发行为却迟迟没有改变。根源在于 Open vSwitch 内部从来不是一张扁平的规则表，而是同时运转着三套机制——用户态的控制面 OpenFlow 流表、内核态的数据面 `datapath` `megaflow` 缓存，以及有状态的 `conntrack` 连接跟踪表。本文继续沿用上一篇里 `cmp-01`（`172.16.10.11`）和 `cmp-02`（`172.16.20.12`）上的 `vm-1` 与 `vm-2` 实验拓扑，先分清 `ovsdb-server`、`ovs-vswitchd` 和 `openvswitch.ko` 三个核心进程的分工，再从「Bridge、Port、Interface 三层对象映射」和 `ovs-vsctl`、`ovs-ofctl`、`ovs-appctl` 三个命令的职责边界起步，手把手带你走完一次报文的慢路径 `upcall`、元组空间搜索与 `megaflow` 通配匹配、`revalidator` 周期校验与计数同步、VXLAN 解封装与安全组触发的多趟 `recirculation` 回环，以及有状态防火墙里 `zone` 隔离重叠 IP 与漏写 `commit` 导致回包变 `+trk+inv` 被丢弃的真实机理。文末我还会给出三种「流」的横向对照表、四大性能瓶颈判据、「核锚点、验控制面、查缓存、看状态」的分层定位流程以及可供跨班交接的四要素排查记录模板，同时提醒你区分内核态与用户态数据面后端的命令差异，彻底告别盲目通读流表。

## 一个让无数运维困惑的现场：为什么流表看起来全对，包却还是丢了

今天我和你分享的主题是：Open vSwitch（OVS）的内部转发架构，重点拆解它的接口、端口、网桥三层对象、OpenFlow 控制面流水线、内核 `datapath` 快速路径缓存，以及 `recirculation` 和 `conntrack` 是如何互相配合的。

在上一篇文章 [[云原生/云网络数据面与故障定位/01 从虚机网卡到物理交换机——完整报文路径|01 从虚机网卡到物理交换机]] 里，我们已经跟着 `vm-1`（`10.10.10.11`）发出的一颗 ICMP 报文穿过 `tap`、`qbr`、`br-int` 和 `br-tun`，跨过物理网络送进了 `cmp-02` 上的 `vm-2`（`10.10.10.12`）。

不过，如果你曾经真正登录过线上计算节点 `cmp-01` 排查 OVS 故障，你几乎一定撞见过这样一个让人抓狂的瞬间：业务反馈 `vm-1` 访问 `vm-2` 不通或者刚刚修改的安全组没有生效，你敲下 `ovs-ofctl dump-flows br-int -O OpenFlow13` 盯了半天，明明看到那条放行规则赫然躺在表里、或者看到新规则已经下发成功，可 `ping` 和抓包却依然沿着旧路径走，甚至把报文无声丢掉。

反过来也同样诡异：有时某条活跃流量在物理网卡上跑得飞快，你却在 `ovs-dpctl dump-flows` 里搜不到任何一条精确匹配 `10.10.10.11 -> 10.10.10.12` 的记录。

**OVS 内部同时存在着「规则、缓存、状态」三套独立机制，把它们当成一张表必然误判。**

在展开命令之前，我们可以先借用快递分拨中心的场景做个直觉映射：控制面的 OpenFlow 流表，就像是厚厚一本分拣规则手册，写满了「来自哪个口、带着什么标签、该跳去哪一步」的完整逻辑，表达力极强但每颗包都逐表翻手册太慢；内核态 `datapath` 里的 `megaflow` 流缓存，就像是分拣员背下来的高频常用路线，遇到同类包裹直接按记忆秒发，根本不去翻手册；而连接跟踪 `conntrack`，则是门口那本访客登记簿，记录着这条 TCP 或 ICMP 会话到底是不是合法已建立的往返流量。

不过，这个类比有一处必须划清的边界：人的记忆可能随时在听到新通知时立刻改口，而内核态 `datapath` 缓存里的条目并不知道用户态 OpenFlow 手册刚刚改了一行，它需要依赖用户态的 `revalidator` 线程后台扫描刷新或等空闲超时才会淘汰——哪怕只差那几百毫秒乃至十秒，在故障现场抓出来的两份输出就会当场「打架」。

为了把这三套机制在操作系统里的真实位置看清楚，我把 OVS 的用户态与内核态协作架构画在了下面这张图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    PKT["报文从 qvoa1b2c3d4-11 或 ens3f0 进入"] --> DP["内核模块 openvswitch.ko<br/>datapath 快路径（哈希查 megaflow 缓存）"]
    DP -->|"缓存命中（99%+ 流量）"| ACT["直接执行动作<br/>如 strip_vlan + set(tunnel) + output"]
    DP -->|"缓存未命中（首包 / 新流）"| NETLINK["Netlink upcall 队列<br/>跨态送入用户态"]

    subgraph USER["用户态进程 ovs-vswitchd"]
        direction TB
        HND["handler 线程<br/>按 ofproto-dpif 逐表匹配 OpenFlow 流表"]
        OFP["OpenFlow 多表流水线<br/>（由 Neutron / OVN 经 ovs-ofctl 写入）"]
        REV["revalidator 线程<br/>定期回扫缓存、统计与清理过期条目"]
        HND <--> OFP
        REV <--> OFP
    end

    NETLINK --> HND
    HND -->|"下发通配后的 megaflow 缓存<br/>并注入首包继续转发"| DP
    REV -.->|"增删改过期或失效条目"| DP
    CT[("内核 conntrack 状态表<br/>ct_state / zone")] <-->|"ct() 查改状态"| DP

    classDef fast fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef slow fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef state fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class PKT,DP,ACT fast
    class NETLINK,HND,OFP,REV slow
    class CT state
```

图 1 OVS 用户态 OpenFlow 控制面、内核态 `datapath` 快路径与 `conntrack` 状态表协作架构

如上图所示，当 `vm-1` 发出一条新连接的首包时，内核态 `openvswitch.ko` 查 `megaflow` 缓存未命中，就会通过 Netlink 把报文「上送慢路径（upcall）」交给用户态 `ovs-vswitchd` 的 `handler` 线程；`handler` 拿着这颗包完整跑一遍 OpenFlow 多表流水线，算出最终应该执行的一串组合动作，再把这条决策压缩成一条通配的 `megaflow` 规则塞回内核缓存。后续同一条流成千上万颗数据包到达时，就再也不用切到用户态翻手册，直接在内核里按哈希命中秒发出去。

顺手看一下 `cmp-01` 上 `ovs-vswitchd` 真实的线程结构，你会立刻把上面那张架构图和操作系统进程对上号：

```bash
# 在 cmp-01 上查看 ovs-vswitchd 的 handler 与 revalidator 工作线程
$ ps -L -p $(pidof ovs-vswitchd) -o pid,tid,pcpu,comm | head -n 12
    PID     TID %CPU COMMAND
   1942    1942  0.4 ovs-vswitchd
   1942    1980  0.1 urcu1
   1942    1984  1.2 handler12
   1942    1985  1.1 handler13
   1942    1986  1.3 handler14
   1942    1987  1.0 handler15
   1942    1992  0.8 revalidator20
   1942    1993  0.7 revalidator21
```

可以看到，用户态进程 `ovs-vswitchd`（PID `1942`）内部明确拆出了两类干活的线程组：`handler12` 到 `handler15` 专职接住内核 Netlink `upcall` 队列里涌上来的新流首包；`revalidator20` 和 `revalidator21` 则专职周期性巡检内核缓存、把流量字节数同步回 OpenFlow 统计，并清理过期或已经和控制面规则矛盾的旧缓存；另外那个 `urcu1` 是负责用户态无锁读-复制-更新（RCU）回收内存的线程。当宿主机遭遇短连接洪水时，你在 `top -H` 里最先看到的往往就是 `handler` 线程飙红。

把这套结构记在心里，日常值班里三类典型怪现象立刻就能各归其位：

- 「流表里根本找不到规则」属于控制面设计意图层的问题，先查上层 Neutron Agent 或 OVN 有没有把规则下发进 OpenFlow 表；
- 「流表是对的但流量行为没变或依然丢包」属于数据面实现层的问题，多半卡在 `datapath` 旧缓存未失效、`recirculation` 异常或者看错了端口映射；
- 「规则和缓存看起来都正常，但连接偶尔建立失败或回包莫名消失」属于状态层的问题，应该直奔 `conntrack` 表的状态位、超时和容量上限去查。

另外还有一个容易被忽略的控制面与数据面解耦参数：`ovs-vsctl get bridge br-int fail_mode`。在 OpenStack Neutron 部署里，它通常被明确设为 `secure`——这意味着哪怕某天控制面 `neutron-openvswitch-agent` 挂掉了，OpenFlow 连接断开，`br-int` 也会老老实实保留既有的隔离流表、丢弃未授权的新流量，绝不会退化成普通二层交换机；反过来，如果谁误把它改成了 `standalone`，控制器一断连 `br-int` 就会自动切回传统 `NORMAL` 自学习交换模式，不同租户的安全组边界可能瞬间失守。

顺手把 OVS 自身的三个核心运行时组件也区分清楚，这样将来看到进程异常时你不会乱 restart：`ovsdb-server` 负责守着磁盘上的 `/etc/openvswitch/conf.db` 数据库，保存网桥、端口和 `tag` 等静态拓扑；`ovs-vswitchd` 负责接管内存里的 OpenFlow 流表，并与内核态交流执行慢路径 `upcall`；内核模块 `openvswitch.ko` 则只负责按 `megaflow` 缓存高速转发报文。如果某天只是 `ovsdb-server` 挂了，正在运行的虚拟机流量通常根本不会中断，只是你暂时无法新建或修改端口；而如果误把 `ovs-vswitchd` 重启了，内存里的 OpenFlow 流表会被瞬间清空，在控制面重新连上来补齐规则之前，虚机网络就会出现明显抖动。

而且顺带提一句控制面下发方式的历史变化：早期 `neutron-openvswitch-agent` 每改一条安全组就要频繁 fork 一个 `ovs-ofctl` 命令行子进程，节点上虚拟机一多光启动 Python 子进程就把 CPU 拖垮了；现代版本默认切成了原生 OpenFlow Socket（如 `of_interface = native`，基于 `os-ken` 库长连接 `127.0.0.1:6633`），流表下发延迟从秒级降到了毫秒级。

接下来，我们就不讲空道理了，直接登录到 `cmp-01`（`172.16.10.11`）上，从最底层的对象映射一层层往上扒开这三套机制。

## 先建立映射锚点：Bridge、Port 与 Interface 的三层对象模型

在真正阅读任何一行流表之前，我们必须先完成一件几乎被一半初学者跳过的准备工作：建立虚拟机 `vm-1` 到 OVS 端口编号的精确映射。否则你打开 `ovs-ofctl dump-flows br-int` 看到的满屏 `in_port=5`、`actions=output:1`，根本就是一堆无意义的天书。

而在 `ovs-vsctl` 管理的配置数据库（`OVSDB`，持久化在 `/etc/openvswitch/conf.db`）里，网桥内部其实严格分为三个概念层次：**Bridge 包含 Port，Port 绑定 Interface，Interface 才对应操作系统网卡或隧道端点。**

这三层之所以要拆开而不是混成一个名词，是因为现实组网里存在链路聚合（Bond）的需要：一个逻辑上的 `Port`（比如外部桥 `br-ex` 上用来做上联冗余的 `bond-uplink`）可以同时绑定两块物理网卡 `Interface`（`ens3f1` 和 `ens3f2`），在流表眼里它们合起来只是一个出口端口；只不过在虚拟机接入 `br-int` 和隧道桥 `br-tun` 时，绝大多数 `Port` 与 `Interface` 是一一对应的，久而久之人们在口头交流里就把两者混叫成「端口」了。

顺带还要把三个日常最常用 OVS 命令行工具的操作边界彻底分清：`ovs-vsctl` 对话的是持久化数据库 `ovsdb-server`，你在 `br-int` 上建的桥、加的端口、`tag=1` 属性即便宿主机重启后依然存在；`ovs-ofctl` 对话的是 `ovs-vswitchd` 内存里的 OpenFlow 控制面流表，一旦 `ovs-vswitchd` 重启规则就会清空，必须靠控制面重新下发；而 `ovs-appctl` 则是直接敲开 `ovs-vswitchd` 管理套接字的万能诊断入口，用来做 `ofproto/trace` 仿真、查看 `dpctl/dump-flows` 快路径缓存、`upcall/show` 水位和 `coverage/show` 速率。记牢这三者的分工，你就不会再犯「用 `ovs-vsctl` 去查流表」或者「重启后奇怪手工加的 `ovs-ofctl` 规则怎么蒸发了」的低级错误。

另外举一个在计算节点和网络节点上都很常见的内部端口排障实例：假设某台宿主机上的监控代理或存储挂载服务死活连不上租户网络里的 `vm-1`（`10.10.10.11`），尽管 `vm-1` 和 `vm-2` 之间互 ping 完全正常。排查时别去折腾安全组，先问自己一句「宿主机到底有没有通过 `type=internal` 端口加入 `tenant-net-a`」，如果没有这个带 `10.10.10.x` 地址和 `tag=1` 的内部接口，宿主机压根就在这个虚拟二层网的门外，自然连不到任何虚机。

而如果你在 `br-ex` 上看到像 `ovs-vsctl add-bond br-ex bond-uplink ens3f1 ens3f2` 这样的上联配置，再查一眼 `ovs-vsctl list port bond-uplink`，就会看到它的 `interfaces` 数组里同时躺着两张网卡的 UUID，直观印证了为什么 `Port` 和 `Interface` 必须拆成两层表建模：上层流表只需指向一个逻辑 `bond-uplink` 端口，底层到底把包散列给哪根物理光纤，全交给 `Port` 自身的 LACP 或 balance-slb 策略处理。

我们在 `cmp-01` 上依次查一下 `br-int`、`Port` 和 `Interface` 的完整属性，看看 Neutron 到底往 `OVSDB` 里写了哪些关键锚点：

```bash
# 在 cmp-01 上查看 vm-1 对应的 Port 与 Interface 对象
$ ovs-vsctl list port qvoa1b2c3d4-11
_uuid               : 4c91e0ab-7b31-42f0-9a12-112233445566
interfaces          : [9f82d1bc-6a40-41e9-8b23-665544332211]
name                : "qvoa1b2c3d4-11"
tag                 : 1
trunks              : []

$ ovs-vsctl list interface qvoa1b2c3d4-11
_uuid               : 9f82d1bc-6a40-41e9-8b23-665544332211
admin_state         : up
external_ids        : {attached-mac="fa:16:3e:11:11:11", iface-id="a1b2c3d4-1100-4a88-9b00-001122334455", iface-status=active, vm-uuid="d84a9012-1111-2222-3333-444455556666"}
ifindex             : 33
link_state          : up
name                : "qvoa1b2c3d4-11"
ofport              : 5
statistics          : {collisions=0, rx_bytes=4829104, rx_dropped=0, rx_errors=0, rx_packets=42190, tx_bytes=6194820, tx_dropped=0, tx_errors=0, tx_packets=48912}
type                : ""
```

仔细读上面 `ovs-vsctl list interface` 的输出，几乎所有排障需要的跨层锚点都在这里了：`name` 是 Linux 网卡名 `qvoa1b2c3d4-11`，`ifindex` 是它在 Linux 内核里的设备编号 `33`，`ofport` 是它在 `br-int` 的 OpenFlow 流表里使用的端口编号 `5`，而 `external_ids` 里直接同时记录了 Neutron Port ID（`iface-id`）、虚拟机 Nova UUID（`vm-uuid`）以及 `vm-1` 的网卡 MAC 地址（`attached-mac="fa:16:3e:11:11:11"`）。

注意 `statistics` 字段也是零开销排障的利器：它记录了这个接口从创建以来的收发包数与丢包数，在决定要不要上 `tcpdump` 之前先对比一眼 `rx_packets` 和 `tx_dropped`，常常几秒钟就能缩小范围。顺便提醒一点，`type: ""` 为空字符串并不是配置漏了，在 OVS 里它默认等价于 `system` 类型，也就是直接接管宿主机上既有的同名 Linux 网络设备。

把一座计算节点和网络节点上的接口全部盘点一遍，你会发现 OVS 端口主要分成四种类型，而且每种类型出故障时的宏观症状完全不一样：

- 系统/物理端口（`type=system`）：绑定物理网卡（比如外部桥 `br-ex` 上的 `ens3f1`），一旦 `link_state` 跌到 `down` 或 Bond 聚合参数不一致，受影响的是整台宿主机上所有走这个出口的流量。
- 虚拟接入端口（`type=system`，绑定 `tap*` 或 `qvo*`）：负责把单个虚拟机接到 `br-int`，出故障时症状精准锁定在单台虚机不通；如果 `vm-1` 重建时旧接口未清理或网卡创建失败，你在这里会看到刺眼的 `ofport: -1` 和 `error: "could not open network device ... (No such device)"`。
- 隧道与补丁端口（`type=vxlan` / `type=geneve` / `type=patch`）：`patch-tun` 负责桥间内存直连，`vxlan-ac10140c` 负责指向 `cmp-02`（`172.16.20.12`）的隧道封装，这类端口出故障时表现为经典的「本机 `vm-1 ↔ vm-3` 通、跨机 `vm-1 ↔ vm-2` 不通」。
- 内部端口（`type=internal`）：这是最容易被新手忽略的一类端口——它不绑定任何外部硬件网卡，而是由 OVS 自己在宿主机协议栈里造出来一块虚拟网卡，让宿主机自己（以及 `qdhcp-*`、`qrouter-*` 命名空间里的 `dnsmasq` 和网关）能够作为一台普通主机接入这个虚拟网络。

关于内部端口 `type=internal` 有一处值得特别交代：你可以回想一下为什么物理机时代宿主机和虚拟机天生在同一个局域网里，而虚拟化时代在 `cmp-01` 上直接 `ping 10.10.10.11` 却根本不通。答案就是宿主机默认不在任何租户虚拟网络里，只有为宿主机或网络命名空间显式创建了 `type=internal` 接口并移入对应命名空间、配上同网段 IP，监控代理、DHCP 和 Metadata 服务才能和虚机说话。

举例来说，在网络节点上的 `qdhcp-tenant-a` 命名空间里，那个给 `vm-1` 分配 `10.10.10.11` 的 `dnsmasq` 进程，就是靠着一张 `br-int` 上挂着的 `tap7f8e9d0c-10` 内部端口（`tag=1`，IP 为 `10.10.10.2/24`）接进 `tenant-net-a` 的；一旦这张内部端口的 `tag` 变成了 `4095` 或者命名空间里 IP 丢失，整个子网的新虚机就全都拿不到地址、连 Metadata 都一起失联。

```bash
# 查看 cmp-01 上 br-int 与 br-tun 全部端口的简要映射表与所在桥
$ ovs-vsctl --format=table --columns=name,ofport,type,error list interface | head -n 10
name             ofport type     error
---------------- ------ -------- -----
br-int            65534 internal ""
patch-tun             1 patch    ""
qvoa1b2c3d4-11        5 ""       ""
qvoc9d0e1f2-33        6 ""       ""
qvod4e5f6a7-99       -1 ""       "could not open network device qvod4e5f6a7-99 (No such device)"
vxlan-ac10140c        2 vxlan    ""

$ ovs-vsctl port-to-br qvoa1b2c3d4-11
br-int

# 核对 OVS 实际创建的隧道汇总端点信息
$ ovs-appctl ofproto/list-tunnels
port 2: vxlan_sys_4789 (vxlan: packet_type=ptap)
```

上面 `ovs-vsctl` 输出里那一行 `qvod4e5f6a7-99` 的 `ofport` 为 `-1`，就是线上最常见的「残留死端口」铁证。比如某次虚机强制删除或计算节点意外掉电后，Nova 已经删掉了 `tap` 和 `qvo` 网卡，但 `OVSDB` 记录还在，结果 `neutron-openvswitch-agent` 反复报错刷日志，甚至旧流表里还残留着指向不存在端口的规则。

同时请记住一个快速定位桥分工的常识：在 `cmp-01` 上，集成桥 `br-int` 是本机所有虚机流量的必经之地，隧道桥 `br-tun` 只管跨宿主机流量，外部桥 `br-ex` 只管南北向进出物理外网的流量。因此「同机不通」绝不用去翻 `br-tun`，「跨机不通」优先盯紧 `br-tun`，「弹性公网 IP 不通」则先去查 `br-ex` 和 `qrouter`，避免在错误的桥上耗光排障时间。

另外顺手留意 `ovs-appctl fdb/show br-int` 里的 MAC 学习表容量与老化时间：默认 `br-int` 的 `mac-table-size` 上限是 `2000` 到 `50000` 条（视版本而定，可通过 `ovs-vsctl get bridge br-int other_config` 查看），`mac-aging-time` 默认是 `300` 秒。如果一台计算节点上托管了大量容器或虚机子接口，一旦 `fdb` 表学满淘汰活跃 MAC，就会引发原本的单播流量退化成未知单播泛洪，表现就是 `br-int` 转发 CPU 莫名升高、同网段虚机之间偶尔抓到不该属于自己的单播帧——排查时只需拿 `ovs-appctl fdb/show br-int | wc -l` 对照一下 `mac-table-size` 上限即可立刻排除。

下面这张结构图把 Nova 虚拟机、Linux 内核设备与 OVS 三层数据库对象的锚点关系完整串了起来，排查任何 OVS 问题之前，第一步都应该顺着这张图确认你手里握着的 MAC、UUID 和 `ofport` 没有张冠李戴。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    VM["vm-1 虚机内 eth0<br/>10.10.10.11<br/>MAC fa:16:3e:11:11:11"] -->|"virtio-net / vhost-net"| TAP["Linux netdev<br/>tapa1b2c3d4-11"]
    TAP -->|"qbr / veth pair"| QVO["Linux netdev<br/>qvoa1b2c3d4-11 (ifindex=33)"]
    QVO -.->|"OVSDB name 绑定"| IFACE["OVS Interface<br/>ofport=5<br/>attached-mac=fa:16:3e:11:11:11"]
    IFACE -->|"interfaces 列表"| PORT["OVS Port<br/>qvoa1b2c3d4-11<br/>tag=1"]
    PORT -->|"ports 列表"| BR["OVS Bridge: br-int<br/>LOCAL=65534 / patch-tun=1"]

    classDef guest fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef linux fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef ovsdb fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class VM guest
    class TAP,QVO linux
    class IFACE,PORT,BR ovsdb
```

图 2 从 `vm-1` 虚拟网卡到 `OVSDB` Bridge / Port / Interface 三层对象的映射锚点

从上图中不难看出，真正把虚拟化层（Nova/Neutron）和宿主机内核层（`netdev`）以及 OpenFlow 流表层（`ofport=5`）牢牢缝合在一起的共同锚点，就是虚拟机 MAC 地址 `fa:16:3e:11:11:11` 和 Neutron Port ID 前缀 `a1b2c3d4-11`。只要先锁定 `br-int` 上 `ofport=5` 和 `tag=1`，再区分开 `br-int`、`br-tun` 和 `br-ex` 三座桥的职责边界，接下来读流表就不再是大海捞针了。

## 顺着流水线读懂 OpenFlow 控制面：表间跳转、动作顺序与 ofproto/trace 仿真

拿到 `ofport=5`、`tag=1` 和 `patch-tun`（`ofport=1`）之后，我们终于可以放心打开 OpenFlow 流表了。

OpenFlow 流表的组织方式叫作「多表流水线（Multi-table Pipeline）」。它就像一条工厂里的分段装配线：报文永远从 `table=0` 进门，每张表只负责检查一小类条件（匹配域），执行完对应的改写或标记（动作），再通过 `resubmit(,下一张表)` 把报文递给下一站，直到撞上最终的 `output` 转发端口或者 `drop` 丢弃动作。

这样拆解流水线的好处非常明显——控制面不需要把「防 MAC 欺骗 × 安全组规则 × 租户 VLAN 翻译 × 远端隧道选择」做成一个几万条的笛卡尔积大表，而是每一层各管各的；但代价也很现实：**读单张表永远看不懂全貌，必须顺着 `resubmit` 跳转链从入口追到出口。**

为了让你一眼看懂真实生产里的 OpenFlow 规则怎么写，我们直接把 `cmp-01` 上启用了原生 `openvswitch` 防火墙的 `br-int` 关键片段摘出来（先按 `in_port` 和 `table` 筛选，而不是全量打印几千行）：

```bash
# 在 cmp-01 上按端口与表号筛选 br-int 的关键 OpenFlow 1.3 流表
$ ovs-ofctl dump-flows br-int -O OpenFlow13 | grep -E 'table=(0|60|71|72|73|94)\b' | head -n 12
 cookie=0x9d1a40b2, table=0, n_packets=94821, priority=0 actions=resubmit(,60)
 cookie=0x9d1a40b2, table=60, n_packets=42190, priority=100,in_port=5 actions=load:0x5->NXM_NX_REG5[],load:0x1->NXM_NX_REG6[],resubmit(,71)
 cookie=0x9d1a40b2, table=71, n_packets=42190, priority=90,ct_state=-trk,ip,in_port=5 actions=ct(table=72,zone=NXM_NX_REG6[0..15])
 cookie=0x9d1a40b2, table=72, n_packets=210, priority=100,ct_state=+trk+new,ip,in_port=5,dl_src=fa:16:3e:11:11:11,nw_src=10.10.10.11 actions=resubmit(,73)
 cookie=0x9d1a40b2, table=72, n_packets=41978, priority=80,ct_state=+trk+est-rel-rpl,ip,in_port=5 actions=resubmit(,94)
 cookie=0x9d1a40b2, table=72, n_packets=2, priority=50,ct_state=+trk+inv actions=drop
 cookie=0x9d1a40b2, table=73, n_packets=210, priority=70,ip,reg5=0x5,nw_dst=10.10.10.0/24 actions=ct(commit,zone=NXM_NX_REG6[0..15]),resubmit(,94)
 cookie=0x9d1a40b2, table=94, n_packets=42188, priority=1,reg5=0x5 actions=NORMAL
```

这八行流表浓缩了 OVS 控制面最精华的五类机制，请你跟着我逐行扫一遍：

第一，看每行开头的 `cookie=0x9d1a40b2`。这是 `neutron-openvswitch-agent` 每次启动时生成的一串「归属印章」：以后 Agent 重新加载流表时，只要先按新 `cookie` 下发完整规则，再删掉所有不等于新 `cookie` 的旧规则，就能在不中断转发的前提下完成流表清理和替换。如果你在排障时发现同一个表里同时躺着两种不同 `cookie` 的规则，那很可能说明上一次 Agent 重启清旧表失败，发生了新老规则打架。

第二，看 `table=60` 里的 `load:0x5->NXM_NX_REG5[]` 和 `load:0x1->NXM_NX_REG6[]`。OpenFlow 只能直接匹配报文字段（源目 MAC、IP、端口、VLAN），它本身并不知道「这颗包来自哪个租户」「应该进哪一个 `conntrack` 隔离区」，所以前序表就用 `REG5`、`REG6` 这类虚拟寄存器元数据，把入端口编号 `5` 和租户隔离区 `zone=1`（对应本地 VLAN `1`）暂存下来，供后续表跨阶段读取。这正是业务语义进入底层流表的唯一通道。

第三，看每条规则的 `priority` 数值。在同一张表里，如果一颗报文同时命中了多条规则，OVS 永远只执行优先级 `priority` 最高的那一条；所以 `table=72` 里 `priority=100` 的新建合法连接检查（同时校验源 MAC 与源 IP 防欺骗）会盖过较低优先级的默认丢弃规则；如果所有规则都不匹配，OVS 不会帮你放行，而是执行隐式 `drop`——这也是为什么新手追跳追到一半「规则突然断了」时，本质上就是掉进了未匹配默认丢弃的黑洞。

第四，看动作（`actions`）的执行顺序铁律：**动作从左到右顺序执行，必须先改写字段或打标，再执行转发或跳转。** 举个经典反例：假设有人手工写了一条测试流表 `actions=output:1,mod_vlan_vid:1`，报文会先按没有 VLAN 标签的原始状态飞出端口 `1`，后面的 `mod_vlan_vid:1` 根本来不及生效；同样地，`br-tun` 里也是先 `strip_vlan`、再 `load:0x64->NXM_NX_TUN_ID[]`，最后才 `output:"vxlan-ac10140c"`。

第五，顺手提醒一个关于流表规模的常见误解：很多运维打开 `ovs-ofctl dump-flows br-int | wc -l` 看到 8,000 多条规则就吓得立刻要重构集群，其实 OpenFlow 流表条数多只影响慢路径（首包 `upcall`）的查找开销，只要快路径缓存命中率高，绝大多数稳态业务转发根本感受不到流表规模的影响。而且为了防止多源 IP 乘以多目的端口的安全组规则引发组合爆炸，现代 OVS 还支持合取匹配（`conjunction`）动作：举个例子，如果某组安全策略要求放行 `50` 个源 IP 访问 `50` 个目的端口，笨办法要写出 `50 × 50 = 2500` 条独立流表，而用 `conjunction` 拆分后只需要 `50 + 50 + 1 = 101` 条规则。在真实 `br-int` 里，它大概长下面这样：

```bash
# 合取匹配示例：用 50+50+1 条规则表达 50×50 种安全组组合
 cookie=0x9d1a40b2, table=73, priority=70,ip,reg5=0x5,nw_src=10.10.20.11 actions=conjunction(100,1/2)
 cookie=0x9d1a40b2, table=73, priority=70,tcp,reg5=0x5,tp_dst=8080 actions=conjunction(100,2/2)
 cookie=0x9d1a40b2, table=73, priority=70,conj_id=100,ip actions=ct(commit,zone=NXM_NX_REG6[0..15]),resubmit(,94)
```

读懂这三行就不难看出控制面的巧思：第一行检查源 IP 满足集合 1（`1/2`），第二行检查目的端口满足集合 2（`2/2`），只有一颗报文同时满足两个维度时，OVS 才会合成内部条件 `conj_id=100` 并触发第三行的 `ct(commit)` 放行。所以以后在排查安全组流表时撞见 `conjunction(100,1/2)`，千万别把它误认成报错或者未知动作，而应该同时去搜 `conj_id=100` 才能看清最终放行去向。

至于刚才提到的动作顺序铁律，我们也顺手把正确和错误两种写法摆在一起对比一眼：

```bash
# 错误顺序：报文先按未打标状态发出端口 1，后面的 mod_vlan_vid 来不及生效
actions=output:1,mod_vlan_vid:1

# 正确顺序：先改写标签字段，再执行转发输出
actions=mod_vlan_vid:1,output:1
```

在 `br-int` 与 `br-tun` 这类多段流水线里，只要出现「流表看着写了 `mod_vlan_vid` 或 `load:...->NXM_NX_TUN_ID[]`，对端抓包却死活不见标签或 VNI 为 0」，第一眼就去核对 `output` 是不是不小心排在了修改动作的前面。另外也顺便记下 `cookie` 掩码清理的原理：如果某次 Agent 崩溃留下了一批 `cookie=0x8a001122` 的旧孤儿流表，管理员在评估并获批后正是靠 `cookie` 前缀匹配才能只扫除过期规则而绝不误伤新表。

还有一个同样让人初看发懵的细节，就在刚才 `br-int` 输出的 `table=71` 里：`ofproto/trace` 在 `ct(table=72,zone=NXM_NX_REG6[0..15])` 后面赫然跟着一行 `drop`。很多工程师看到这行 `drop` 就以为安全组把报文丢掉了，其实恰恰相反——正如它下面英文注释写的那样，`ct()` 动作会把报文克隆一份送进内核连接跟踪并回环到 `table=72` 继续跑，而原来那份还没带连接跟踪状态的旧上下文则顺手 `drop` 终止，防止同一颗包沿着两条路径被重复转发两次。

如果每次排查都要人工顺着 `table=0 → 60 → 71 → 72 → 73 → 94 → br-tun 0 → 2 → 20` 肉眼追几百行 `ovs-ofctl` 输出，那不仅效率低下，而且极易漏看某条优先级更高的规则。好在 OVS 原生内置了一个堪称神器的只读仿真命令：`ovs-appctl ofproto/trace`。

你可以直接把一颗虚拟构造的报文特征（入端口、源目 MAC、源目 IP、协议类型）喂给 `ofproto/trace`，它不会往线上发哪怕一个真实字节，却会把这颗包在用户态 `ofproto-dpif` 流水线里经历的每一张表、命中的每一条规则、跳进 `br-tun` 后的封装动作，乃至最终生成出来的 `datapath megaflow` 掩码，原原本本打印出来。

```bash
# 第一趟：在 cmp-01 上仿真 vm-1 (ofport=5) 发往 vm-2 (10.10.10.12) 的 ICMP 首包（尚未查 conntrack）
$ ovs-appctl ofproto/trace br-int \
  in_port=5,dl_src=fa:16:3e:11:11:11,dl_dst=fa:16:3e:22:22:22,dl_type=0x0800,nw_src=10.10.10.11,nw_dst=10.10.10.12,nw_proto=1,icmp_type=8,icmp_code=0 \
  --ct-next 'trk,new'
Flow: icmp,in_port=5,vlan_tci=0x0000,dl_src=fa:16:3e:11:11:11,dl_dst=fa:16:3e:22:22:22,nw_src=10.10.10.11,nw_dst=10.10.10.12,nw_tos=0,nw_ecn=0,nw_ttl=0,icmp_type=8,icmp_code=0

bridge("br-int")
----------------
 0. priority 0
    resubmit(,60)
60. in_port=5, priority 100
    load:0x5->NXM_NX_REG5[]
    load:0x1->NXM_NX_REG6[]
    resubmit(,71)
71. ct_state=-trk,ip,in_port=5, priority 90
    ct(table=72,zone=NXM_NX_REG6[0..15])
    drop
     -> A clone of the packet is forked to recirculate. The forked pipeline will be resumed at table 72.
     -> Sets the packet to an untracked state, and clears all the conntrack fields.

===============================================================================
recirc(0x1a) - resume conntrack with default ct state from command line
===============================================================================
Flow: recirc_id=0x1a,ct_state=new|trk,ct_zone=1,icmp,in_port=5,vlan_tci=0x0000,dl_src=fa:16:3e:11:11:11,dl_dst=fa:16:3e:22:22:22,nw_src=10.10.10.11,nw_dst=10.10.10.12,...

bridge("br-int")
----------------
    thaw
        Resuming from table 72
72. ct_state=+new+trk,ip,in_port=5,dl_src=fa:16:3e:11:11:11,nw_src=10.10.10.11, priority 100
    resubmit(,73)
73. ip,reg5=0x5,nw_dst=10.10.10.0/24, priority 70
    ct(commit,zone=NXM_NX_REG6[0..15])
    resubmit(,94)
94. reg5=0x5, priority 1
    NORMAL
     -> forwarding to learned port

bridge("br-tun")
----------------
 0. in_port=1, priority 1
    resubmit(,2)
 2. dl_dst=00:00:00:00:00:00/01:00:00:00:00:00, priority 0
    resubmit(,20)
20. dl_vlan=1,dl_dst=fa:16:3e:22:22:22, priority 2
    strip_vlan
    load:0x64->NXM_NX_TUN_ID[]
    output:2
     -> output to native tunnel
     -> tunneling to 172.16.20.12 via ens3f0

Final flow: recirc_id=0x1a,eth,icmp,ct_state=new|trk,ct_zone=1,reg5=0x5,reg6=0x1,in_port=5,dl_vlan=1,...
Megaflow: recirc_id=0x1a,ct_state=+new+trk,eth,ip,in_port=5,dl_src=fa:16:3e:11:11:11,dl_dst=fa:16:3e:22:22:22,nw_src=10.10.10.11,nw_dst=10.10.10.0/24,nw_frag=no
Datapath actions: ct(commit,zone=1),set(tunnel(tun_id=0x64,src=172.16.10.11,dst=172.16.20.12,ttl=64,tp_dst=4789,flags(df|key))),2
```

注意我在命令末尾加的 `--ct-next 'trk,new'` 参数：正是靠这个参数，`ofproto/trace` 才一口气帮我们把 `recirc(0x1a)` 前后两趟流水线、跨过 `patch-tun` 跳进 `br-tun`、查完 `table=20` 剥 VLAN 填 VNI `0x64`、乃至最终下发给内核 `datapath` 的那串 `set(tunnel(...)),2` 动作全部还原了出来。

请特别留心倒数第二行的 `Megaflow:` 这一行：哪怕你仿真的是发往单个 IP `10.10.10.12` 的 ICMP 包，用户态生成的缓存掩码却只匹配到了 `nw_dst=10.10.10.0/24` 网段——因为它自动看穿了 `table=73` 里放行的是整个子网，所以根本没必要把单机 IP 写死。这就是下面我们要展开的 `megaflow` 现场生成过程。

下面这张流程图把这颗报文从 `br-int` 到 `br-tun` 的完整多表跳转链画成了一张一目了然的路线图，你可以对照上面的 `ofproto/trace` 逐跳印证。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph BI["br-int 集成桥流水线"]
        direction LR
        T0["table=0<br/>入口分发"] --> T60["table=60<br/>REG5=5, REG6=1"]
        T60 --> T71["table=71<br/>ct(zone=1, table=72)"]
        T71 -->|"recirc(0x1a)"| T72["table=72<br/>检查 ct_state"]
        T72 -->|"+trk+new & 防欺骗"| T73["table=73<br/>ct(commit) + resubmit"]
        T72 -->|"+trk+inv"| DROP["drop 丢弃"]
        T73 --> T94["table=94<br/>NORMAL → patch-tun (tag=1)"]
    end

    subgraph BT["br-tun 隧道桥流水线"]
        direction LR
        BT0["table=0<br/>in_port=patch-int"] --> BT2["table=2<br/>单播 / 广播分流"]
        BT2 -->|"单播"| BT20["table=20<br/>strip_vlan + VNI=0x64"]
        BT2 -->|"广播/未知"| BT22["table=22<br/>泛洪到所有隧道口"]
        BT20 --> VXLAN["vxlan-ac10140c<br/>送出 172.16.20.12:4789"]
    end

    T94 -.->|"逻辑直连"| BT0

    classDef bi fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef bt fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class T0,T60,T71,T72,T73,T94 bi
    class BT0,BT2,BT20,BT22,VXLAN bt
    class DROP err
```

图 3 `cmp-01` 上 `vm-1` 发往 `vm-2` 的 OpenFlow 多表流水线跳转路线

从上图中不难看出，在排查「某台虚机流量到底去哪了」这类问题时，最容易出岔子的往往不是 `ofproto/trace` 跑不过，而是你忘了传入关键上下文参数（比如 `--ct-next` 模拟连接状态，或者 `in_port` 写错了网桥端口编号）；记住：**`ofproto/trace` 只回答控制面规则推演结果，不能替你发现旧缓存或实时表满。** 要看到真实线上此刻正在跑的转发路径，我们必须钻进内核 `datapath` 去看另一条命令。

## 钻进内核 datapath 快路径：megaflow 通配缓存、revalidator 与 recirculation

在早年 Open vSwitch 1.x 时代，内核态 `datapath` 用的是叫作「微流（Microflow / Exact-Match Cache）」的精确缓存：一颗包经过用户态算完动作后，内核把这颗包的源目 MAC、源目 IP、协议、源目 TCP 端口甚至 TTL 全部精确记录下来做哈希键。

这种设计在普通长连接下很快，可一旦线上遭遇端口扫描、短连接 HTTP 洪水或者 SYN Flood（攻击者每发一颗包都随机换一个源端口），内核缓存条目瞬间就会爆炸到几十万条，哈希表退化、内存吃紧，大量报文被迫不停 `upcall` 冲进用户态，把 `ovs-vswitchd` 的 CPU 直接打满到 100%。

为了彻底解决这个问题，现代 Open vSwitch（2.x 及以后版本）在内核里构建了三级缓存体系：最前面是一层极小的每核精确匹配缓存（EMC，Exact-Match Cache），命中它连通配掩码比对都省了；EMC 没命中就查核心主力 **megaflow 通配缓存**；两层缓存全没命中，才走 Netlink `upcall` 上送用户态 `handler` 线程。

`megaflow` 的思想非常朴素：当 `handler` 线程在用户态推演 OpenFlow 流表时，它不仅算出动作，还会顺手记下「在这整条流水线里，我到底真正检查过这颗包的哪些字段」。如果流水线从头到尾只看了 `in_port=5`、以太类型是 IPv4、目的 MAC 是 `fa:16:3e:22:22:22`、`dst IP` 属于 `10.10.10.0/24`，压根没关心过它的 TCP 源端口和 TTL，那么塞进内核 `datapath` 的那条 `megaflow` 缓存就会把源端口和 TTL 统统通配忽略掉。

**这样一来，成千上万条源端口各不相同的短连接，在内核里往往只需一条 `megaflow` 就能命中秒发。**

现在，我们就在 `cmp-01` 上敲下真正查看内核快路径缓存的命令——注意命令前缀不再是 `ovs-ofctl`，而是 `ovs-appctl dpctl/dump-flows -m`（在纯内核态部署里旧命令 `ovs-dpctl dump-flows` 也能看，但 `ovs-appctl dpctl/dump-flows -m` 同时兼容内核 `datapath` 与 DPDK 用户态 `datapath`，并且 `-m` 会把关键的 `ufid` 和通配信息完整打出来）：

```bash
# 在 cmp-01 上查看真实的内核 datapath megaflow 缓存与命中统计
$ ovs-appctl dpctl/show
system@ovs-system:
  lookups: hit:94812041 missed:124912 lost:0
  flows: 184
  masks: hit:189402190 total:11 hit/pkt:2.00
  port 0: ovs-system (internal)
  port 1: br-int (internal)
  port 2: vxlan_sys_4789 (vxlan: packet_type=ptap)
  port 5: qvoa1b2c3d4-11
  port 6: qvoc9d0e1f2-33

$ ovs-appctl dpctl/dump-flows -m | grep -E 'qvoa1b2c3d4-11|recirc_id\(0x1a\)'
ufid:8b21c4e0-..., recirc_id(0),dp_hash(0/0),in_port(qvoa1b2c3d4-11),ct_state(-trk),eth(),eth_type(0x0800),ipv4(frag=no), packets:42190, bytes:4829104, used:0.124s, actions:ct(zone=1),recirc(0x1a)
ufid:9c43d7f1-..., recirc_id(0x1a),dp_hash(0/0),in_port(qvoa1b2c3d4-11),ct_state(+trk+est-rel-rpl),eth(src=fa:16:3e:11:11:11,dst=fa:16:3e:22:22:22),eth_type(0x0800),ipv4(frag=no), packets:41978, bytes:4811200, used:0.124s, actions:set(tunnel(tun_id=0x64,src=172.16.10.11,dst=172.16.20.12,ttl=64,tp_dst=4789,flags(df|key))),vxlan_sys_4789
```

请你仔细品味上面这两段极具信息量的输出，它们直接解开了我们在第一节留下的全部困惑：

1. 先看 `dpctl/show` 里的 `lookups: hit:94812041 missed:124912 lost:0`、`flows: 184` 以及紧跟着的那行 `masks: hit:189402190 total:11 hit/pkt:2.00`。整台宿主机虽然配置了几千条 OpenFlow 控制面流表，但活跃的内核 `megaflow` 缓存总共只有 `184` 条，缓存命中率高达 `99.87%`（`hit / (hit + missed)`）；而 `masks` 那一行直接揭露了 `megaflow` 的底层查询算法——元组空间搜索（Tuple Space Search，TSS）。简单来说，所有拥有相同掩码组合（例如只看 `in_port + ct_state + eth_type`）的缓存条目会被归入同一张哈希桶子表，这台 `cmp-01` 上全部 `184` 条缓存总共只归属 `11` 种不同掩码（`total:11`），平均每颗包只要做 `2.00` 次掩码哈希查找（`hit/pkt:2.00`）就能精准命中。如果某天 `total` 涨到好几百且 `hit/pkt` 飙到几十，那就说明某些奇葩安全组规则把掩码切得太碎，快路径哈希已经开始退化了。至于 `lost:0` 则是更直接的健康红灯——一旦 `lost` 大于 0 且持续增长，就说明 `upcall` 流量太猛、用户态 `handler` 线程处理不过来，新连接首包正在 Netlink 队列里被硬生生丢弃，线上业务已经出现间歇性建连超时。
2. 再看 `dpctl/dump-flows -m` 里的 `used:0.124s`。它告诉你这条缓存规则在 `0.124` 秒前刚刚被真实流量命中过；同时你看第二行里的 `ipv4(frag=no)`，它根本没有把 `src=10.10.10.11` 或 `dst=10.10.10.12` 写进匹配键里——这就是为什么第一节里你用 `grep 10.10.10.12` 在 `dpctl dump-flows` 里搜了半天却一无所获。它被 `megaflow` 合并通配掉了，而且 `br-int` 与 `br-tun` 两座桥的七八张 OpenFlow 表，在内核里被直接压扁合成了 `vxlan_sys_4789` 这一步终态动作。
3. 最后看 `dpctl/show` 里的端口名 `port 2: vxlan_sys_4789`。在内核 `datapath` 层面，OVS 根本不给每一个远端宿主机分别创建独立的内核网口，而是让所有远端 VXLAN 隧道共用同一只内核 `vxlan_sys_4789` 后端端口，具体发给哪个对端宿主机 IP（`172.16.20.12`）、填哪个 VNI（`0x64`），全靠每条 `megaflow` 动作里的 `set(tunnel(...))` 动态指定。

理解了 `megaflow` 的「合并」与「扁平化」之后，你再也不该去比较「OpenFlow 流表条数」和「`datapath` 缓存条数」为什么对不上——**跨面比对的唯一正确口径，是比较最终转发目标动作是否一致。**

这里还可以顺手避开一个在真实生产集群里非常隐蔽的性能坑位，那就是「规则写得太细导致 `megaflow` 掩码爆炸」。举个例子，假设某个安全组或限速策略为了精准匹配，在规则里写了大量零碎的源端口段（例如 `tp_src=1024..65535` 拆成几十段掩码），原本一条就能兜住五千条连接的 `megaflow` 瞬间就被拆成了几百条彼此独立的子缓存，上面 `dpctl/show` 里的 `masks: total` 和 `hit/pkt` 会跟着一路飙高，最终让每颗包的内核查表耗时从几十纳秒恶化成几微秒，业务吞吐肉眼可见地下滑。

相反，如果规则尽量按整段 CIDR（如 `10.10.10.0/24`）和常见目的端口编写，不要在热点流水线上随意检查随机变化的源端口或 TTL 字段，`megaflow` 就能把几千条短连接舒舒服服地折叠成几条缓存。这也是为什么我们在排查「`ovs-vswitchd` CPU 不高、可转发延迟却莫名偏高」的问题时，总是会盯着 `dpctl/show` 里的 `masks: total` 和 `hit/pkt` 这两个数字不放。

接下来再说缓存的生命周期与淘汰机制。内核 `datapath` 里的每条 `megaflow` 条目都经历「未命中上慢路径生成 → 持续命中刷新 `used` 时间戳 → 失效淘汰」三个阶段，而站在背后负责掌管淘汰节奏的，正是 `ovs-vswitchd` 里的后台 `revalidator` 线程。

而且 `revalidator` 其实还偷偷承担着另一项容易被忽视的会计职责：我们在前面第 3 节之所以能靠 `ovs-ofctl dump-flows` 的 `n_packets` 和 `n_bytes` 判断哪条规则命中了流量，并不是因为每颗快路径报文都跑回用户态去加了 `1`，而是 `revalidator` 在每次巡检扫盘时，顺手把内核 `datapath` 各条 `megaflow` 的新增包数和字节数「拉」回用户态，再按映射关系累加进对应的 OpenFlow 流表计数器里。理解了这个同步滞后，你就不会在刚打完一秒钟 `ping` 包立刻查 `ovs-ofctl` 看到 `n_packets` 还没变时大惊小怪了。

我们可以直接用 `ovs-appctl upcall/show` 看一眼 `cmp-01` 上此刻的 `revalidator` 负载和缓存水位：

```bash
# 在 cmp-01 上查看 upcall 与 revalidator 缓存管理水位
$ ovs-appctl upcall/show
system@ovs-system:
  flows         : (current 184) (avg 179) (max 246) (limit 200000)
  offloaded flows : 0
  dump duration : 3ms
  ufid enabled : true

  12: (keys 2)
  13: (keys 3)
  14: (keys 1)
  15: (keys 2)
```

把目光停在 `limit 200000`、`offloaded flows : 0` 和 `dump duration : 3ms` 这三处数值上。在默认配置下，`revalidator` 会每隔约 `500` 毫秒巡检一遍内核缓存：如果某条流表的空闲时间（`used` 值）超过了 `max-idle`（默认 `10,000` 毫秒，即 10 秒），或者活跃缓存总量逼近 `limit` 上限导致 `revalidator` 动态收紧了空闲阈值，它才会把老条目删掉；而当上层控制面刚刚修改了一条 OpenFlow 安全组规则时，`revalidator` 需要把受影响的旧 `megaflow` 重新放到新流表上跑一遍 `revalidate` 验证，验证不一致才删掉重学。一旦节点上 `dump duration` 动辄飙到几百毫秒以上，说明 `revalidator` 已经忙到跟不上节奏了，新规则生效自然会肉眼可见地变慢。至于 `offloaded flows : 0`，则表明当前机器没有开启基于智能网卡 TC flower 的硬件流表卸载（开启后符合条件的 `megaflow` 会直接下沉到物理网卡芯片上转发，进一步绕过宿主机 CPU）。

你可以想象一次非常真实的「改了规则却不生效」的现场：运维在 `cmp-01` 上把安全组里放行 `10.10.10.11 -> 10.10.10.12` 的规则删掉了，`ovs-ofctl dump-flows` 和 `ofproto/trace` 都已经明确返回 `drop`；可是 `vm-1` 里那个每秒都在发心跳的长连接偏偏还通着。此刻把控制面与数据面的输出并排摆在屏幕上，反差会极其刺眼：

```bash
# 控制面仿真（新规则已生效）：应当丢弃
$ ovs-appctl ofproto/trace br-int in_port=5,ip,nw_src=10.10.10.11,nw_dst=10.10.10.12 --ct-next 'trk,est' | tail -n 2
Final flow: unchanged
Datapath actions: drop

# 内核数据面缓存（revalidator 尚未扫除）：实际仍在转发
$ ovs-appctl dpctl/dump-flows -m | grep 'qvoa1b2c3d4-11'
ufid:9c43d7f1-..., recirc_id(0x1a),in_port(qvoa1b2c3d4-11),ct_state(+trk+est-rel-rpl),..., packets:42104, used:0.080s, actions:set(tunnel(tun_id=0x64,src=172.16.10.11,dst=172.16.20.12,ttl=64,tp_dst=4789,flags(df|key))),vxlan_sys_4789
```

看到 `used:0.080s` 和 `packets:42104` 还在往上跳，而上面的 `trace` 已经给出了 `drop`，根因就已经水落石出了——`revalidator` 还没完成本轮重验证清除，或者因为高负载 `dump duration` 变长导致清除出现了延迟。记住：排查时先观察 `used` 字段是不是在停止增长或等待几秒让后台线程自然淘汰，千万不要为了图快在线上随手敲 `ovs-appctl dpctl/del-flows` 清空全部缓存——那是一个高风险写操作，一旦把上万条活跃流同时打回慢路径 `upcall`，瞬间就会把 `ovs-vswitchd` CPU 冲爆并引发 `lost` 丢包，任何清除缓存动作都必须先走变更审批并评估业务冲击。

同时再补一条关于排查工具选择的硬提醒：在老式文档里常见到 `ovs-dpctl dump-flows`，但在启用了 DPDK（`datapath_type=netdev` 用户态数据面）的宿主机上，数据包压根不进内核 `openvswitch.ko` 模块，而是由绑死独占 CPU 核的 PMD（Poll Mode Driver）线程直接在用户态轮询收发，此时敲 `ovs-dpctl` 只能看到一片空表。你可以随时用 `ovs-vsctl get bridge br-int datapath_type` 确认当前宿主机到底是内核态（`system`）还是用户态（`netdev`），并且养成统一使用 `ovs-appctl dpctl/dump-flows -m` 的习惯，就能无缝兼容两种数据面。至于调试日志 `ovs-appctl vlog/set dpif:dbg`，在高并发生产节点上同样属于高危操作——一秒钟能刷出数万行日志打满根分区磁盘并严重拖慢 `handler` 线程，非到万不得已并提前做好限时恢复预案，绝不要轻易打开。

另外，仔细回头看上面 `dpctl/dump-flows -m` 的输出，你一定注意到了一个高频出现的关键字：`recirc_id(0x1a)` 和 `recirc(0x1a)`。

所谓 **recirculation（报文回环再注入）**，本质上非常直白：有些转发动作必须「先对报文做一次改变或查一次外部状态表，拿到新信息之后，再回到流水线里根据新结果做第二次判断」，单趟哈希查找根本无法一次算完，所以内核只能把这颗包贴上一个编号 `recirc_id`，原地重新送回 `datapath` 入口再跑第二趟。

在云网络里，最常见的两大 `recirculation` 来源就是：

- `conntrack` 状态查询：正如你在 `cmp-01` 上看到的那样，第一趟 `recirc_id(0)` 执行 `ct(zone=1),recirc(0x1a)` 把包送进 Linux 连接跟踪模块；拿到 `+trk+est` 或 `+trk+new` 状态后，包带着 `recirc_id(0x1a)` 回来跑第二趟，才能决定是放行封装还是 `drop` 丢弃。
- 隧道解封装（VXLAN/Geneve Decap）：对端 `cmp-02` 收到来自 `vxlan_sys_4789` 的封装包时，第一趟只看外层 IP/UDP 头部判断它属于哪个隧道并剥掉外层 50 字节；剥完之后才能露出的内层 `fa:16:3e:11:11:11 → fa:16:3e:22:22:22` 和 `10.10.10.11 → 10.10.10.12`，必须触发 `recirc` 重新送回流水线做第二趟内层匹配，如果开了原生 OVS 防火墙，还要再做一次 `ct()` 引发第三次匹配。

我们直接看一眼对端 `cmp-02` 上真实的入向解封装 `megaflow` 三连跳输出，再对照下面的时序图走一遍：

```bash
# 在 cmp-02 上查看入向 VXLAN 报文对应的多趟 recirculation 缓存
$ ovs-appctl dpctl/dump-flows -m | grep -E 'vxlan_sys_4789|recirc_id\(0x2[12]\)'
ufid:3a12b001-..., recirc_id(0),in_port(vxlan_sys_4789),tunnel(tun_id=0x64,src=172.16.10.11,dst=172.16.20.12,ttl=61,flags(-df+key)),eth(),eth_type(0x0800),ipv4(frag=no), packets:64120, used:0.088s, actions:push_vlan(vid=3,pcp=0),recirc(0x21)
ufid:3a12b002-..., recirc_id(0x21),in_port(vxlan_sys_4789),ct_state(-trk),eth(),eth_type(0x0800),ipv4(frag=no), packets:64120, used:0.088s, actions:ct(zone=3),recirc(0x22)
ufid:3a12b003-..., recirc_id(0x22),in_port(vxlan_sys_4789),ct_state(+trk+est-rel-rpl),eth(src=fa:16:3e:11:11:11,dst=fa:16:3e:22:22:22),eth_type(0x0800),ipv4(frag=no), packets:64118, used:0.088s, actions:pop_vlan,tape5f6a7b8-22
```

这三行输出的逻辑接力清晰得像代码一样：第一行认出外层隧道 `tun_id=0x64`（VNI `100`）打上 `cmp-02` 的本地 `vid=3` 后触发 `recirc(0x21)`；第二行执行 `ct(zone=3)` 查询连接状态后触发 `recirc(0x22)`；第三行确认状态为 `+trk+est` 且目的 MAC 是 `vm-2`，于是执行 `pop_vlan` 摘掉临时标签，直接扔进 `tape5f6a7b8-22`。如果哪天你发现包到了 `cmp-02` 却进不了 `vm-2`，只要把这三行的 `packets` 计数上下一核对，就能瞬间看穿包到底死在了第几趟。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant NIC as "cmp-02 ens3f0"
    participant DP as "datapath (openvswitch.ko)"
    participant CT as "conntrack (zone=3)"
    participant TAP as "tape5f6a7b8-22 (vm-2)"

    NIC->>DP: "入包: 172.16.10.11 -> 172.16.20.12:4789 (VNI=100)"
    Note over DP: "第 1 趟 (recirc_id=0)：识别 tunnel vni=0x64 并剥除 50B 外层头"
    DP->>DP: "push_vlan(3) + recirc(0x21)：重入流水线"
    Note over DP: "第 2 趟 (recirc_id=0x21)：匹配入向安全组"
    DP->>CT: "ct(zone=3)：查询内层五元组连接状态"
    CT-->>DP: "返回 ct_state=+trk+est (或 +new)"
    DP->>DP: "recirc(0x22)：带着 ct_state 重入流水线"
    Note over DP: "第 3 趟 (recirc_id=0x22)：命中放行规则并 pop_vlan"
    DP->>TAP: "output: tape5f6a7b8-22 送入 vm-2"
```

图 4 `cmp-02` 接收 VXLAN 报文并经解封装与 `conntrack` 触发多趟 `recirculation` 的执行时序

从上图中不难看出，为什么你在隧道加安全组的宿主机上查看 `datapath` 时，流表条目动辄比纯物理直连场景多出两三倍，而且 `dpctl/show` 里的 `masks: hit/pkt` 显示每颗包平均要查好几次掩码表。这并不是哪儿配错了，而是「一次查外层隧道、一次查内层 MAC 与安全组、一次读 `conntrack` 状态」的机制必然代价；在长连接吞吐稳态下，每一趟都能在内核缓存里直接命中，代价完全可控，只有在超大量极短连接并发时，`recirculation` 叠加 `upcall` 才会真正放大 CPU 开销。

## OVS 里的有状态防火墙与性能边界：conntrack 状态机、三大陷阱与分层定位

在上一节的 `br-int` 流表和 `recirculation` 时序里，我们已经反复碰见了一个绕不过去的核心角色——连接跟踪 `conntrack`。它既是原生 `openvswitch` 安全组能够「只放行出方向、不用手动写回包规则」的秘密武器，也是 NAT 地址映射赖以生存的底座（Linux 通用 `conntrack` 机制也可以对照阅读 [[Linux/网络转发与虚拟网络/09 conntrack——连接跟踪、NAT 与表满|conntrack 连接跟踪]]）。

在 OVS 流水线里，报文要被有状态规则识别，必须先走一遍 `ct()` 动作并带上正确的 `zone` 隔离编号。还记得第一篇里我们提过的两个租户同时使用重叠网段 `10.10.10.0/24` 吗？如果在 `conntrack` 表里不区分 `zone`，租户 A（`tag=1`）和租户 B（`tag=2`）发出的两条 `10.10.10.11 → 10.10.10.12` 连接就会在连接跟踪表里当场撞车，甚至造成跨租户串包。所以 Neutron 才会把本地 VLAN `tag`（`zone=1`、`zone=2`）写进 `REG6` 传给 `ct(zone=...)`，让不同租户拥有各自逻辑隔离的状态空间。我们直接用 `conntrack -L` 看两条真实共存的记录：

```bash
# 在 cmp-01 上查看不同租户重叠 IP 在不同 conntrack zone 中隔离共存
$ conntrack -L -p tcp --dport 80 | grep '10.10.10.11'
tcp  6 431992 ESTABLISHED src=10.10.10.11 dst=10.10.10.12 sport=49812 dport=80 src=10.10.10.12 dst=10.10.10.11 sport=80 dport=49812 [ASSURED] mark=0 zone=1 use=1
tcp  6 431980 ESTABLISHED src=10.10.10.11 dst=10.10.10.12 sport=49812 dport=80 src=10.10.10.12 dst=10.10.10.11 sport=80 dport=49812 [ASSURED] mark=0 zone=2 use=1
```

看清这两行输出末尾的 `zone=1` 和 `zone=2` 了吗？哪怕五元组里的源 IP、目的 IP、协议、源端口 `49812` 和目的端口 `80` 一模一样，它们在内核连接跟踪哈希表里依然是两条井水不犯河水的独立会话。

经过 `ct()` 查询之后，OVS 会给这颗报文打上一组 `ct_state` 标志位，最常见的五个状态标志和关键动作非常清晰：

- `-trk`（Untracked）：报文还没被送进 `conntrack` 查过，此时必须先调用 `ct(table=...,zone=...)` 去送检。
- `+trk+new`（New）：这是 `conntrack` 里从未见过的一条新连接首包；**只有放行后显式执行 `ct(commit,zone=...)`，这条连接才会被真正写入状态表。**
- `+trk+est`（Established）：属于状态表里已经提交且见过双向通信的连接，回程流量直接命中这条放行，不需要用户再去配一条对称的入方向安全组规则。
- `+trk+rel`（Related）与 `+rpl`（Reply）：`+rel` 代表虽然自身是新报文，却从属于某条已存在连接（最典型的例子就是下一篇要讲的 ICMP `Fragmentation Needed` 差错报文，它靠 `+rel` 才能穿过安全组回到发送方虚机）；`+rpl` 则标示这颗包属于回程方向。
- `+trk+inv`（Invalid）：报文无法匹配任何合法状态，比如非法的 TCP 标志位组合、连接早已超时被清除后迟到的残余数据包、或者首包根本没执行过 `commit` 导致回包变成孤儿。

说到「忘记 `commit`」，这其实是手写 OVS 流表或排查安全组异常时最经典的一个陷阱：设想 `cmp-01` 上某条出方向 `table=73` 自定义规则不慎漏写了 `commit` 参数，去向的 TCP SYN 包本身被放行送到了 `vm-2`，可 `conntrack` 表里根本没留下记录；等半毫秒后 `vm-2` 的 SYN-ACK 回包抵达 `cmp-01`，查表一看既不是已提交连接又不属于合法入向首包，立刻在 `table=72` 里被判成 `+trk+inv` 或落入默认丢弃，现象就是极难肉眼看出的「抓包看到去程发出、回程也在对端发了，但一进 `cmp-01` 就无声消失」。

而且在做 `conntrack` 容量规划时，不能拍脑袋瞎填一个大数字，需要把三个物理参数一起算清楚：第一，单条 `nf_conn` 内核对象大约占用 `320` 字节左右的非分页内核内存（Slab），假设一台宿主机按 `262144` 条上限预留，极限情况下大约吃掉 `80 MB` 内存，但如果盲目拉到一千万条就会白白划走超过 `3 GB` 内核内存；第二，哈希桶数量 `nf_conntrack_buckets`（即 `/sys/module/nf_conntrack/parameters/hashsize`）建议按上限的四分之一配置，桶太小会导致哈希链过长，上面 `conntrack -S` 输出里的 `search_restart` 计数就会大幅攀升，拖慢多核并发查表速度；第三，记得把安全组和 NAT 共用同一张表的叠加水位一起算进峰值里，至少在 `80%` 水位配好告警，而不是等业务报间歇性超时再回头翻日志。

除此之外，还要留意不同协议在 `conntrack` 里的默认空闲超时参数，尤其是像 UDP 业务或者数据库长连接池这类容易跨过超时阈值的流量：

```bash
# 在 cmp-01 上核对 conntrack 哈希桶数与常见协议超时（单位：秒）
$ cat /sys/module/nf_conntrack/parameters/hashsize
65536

$ sysctl net.netfilter.nf_conntrack_tcp_timeout_established net.netfilter.nf_conntrack_tcp_timeout_time_wait net.netfilter.nf_conntrack_udp_timeout net.netfilter.nf_conntrack_udp_timeout_stream
net.netfilter.nf_conntrack_tcp_timeout_established = 432000
net.netfilter.nf_conntrack_tcp_timeout_time_wait = 120
net.netfilter.nf_conntrack_udp_timeout = 30
net.netfilter.nf_conntrack_udp_timeout_stream = 180
```

你可以看到，`hashsize` 的 `65536` 正好等于 `262144 / 4`，说明哈希桶配比合理；而 `tcp_timeout_established` 默认长达 `432000` 秒（整整 5 天），这意味着如果某台业务虚机疯狂建长连接却不正常发 FIN 挥手关闭，僵尸 TCP 条目会在 `conntrack` 表里硬生生躺满五天不走；相反，单向或低频的 UDP 心跳只要安静超过 `30` 秒就会被踢出表，下一次对端回包到达时就会被当成陌生包丢掉。

如果业务侧反馈「数据库长连接每隔几十分钟就莫名断开一次」或者「高并发短连接压测时 `TIME_WAIT` 直接把状态表撑满」，别只顾着把 `nf_conntrack_max` 无休止地往大调，先用 `conntrack -L | awk '{print $4}' | sort | uniq -c | sort -rn` 统计一下到底是哪一种状态的条目占了大头，再配合应用层的 TCP Keepalive 和连接池回收策略一起治理，往往比单纯扩表更治本。同时也要清楚修改 `sysctl` 参数和 `hashsize` 属于写操作，并且 `nf_conntrack_max` 调大后内存上限跟着变化，线上调整前务必做好内存核算与回退方案。

同时，由于 `conntrack` 和 NAT（如 `qrouter` 或 DVR 上的浮动 IP 与 SNAT）常常共用宿主机内核同一张全局状态表，它们的容量需求是叠加在一起的。我们在 `cmp-01` 上查看 `conntrack` 使用量与容量水位时，建议同时跑下面四条只读命令：

```bash
# 在 cmp-01 上查看 OVS 侧、系统级 conntrack 水位及 ovs-vswitchd 覆盖率趋势
$ ovs-appctl dpctl/ct-stats-show | head -n 10
Connections Stats:
    Total: 18422
    TCP:   16204
    UDP:   2190
    ICMP:  28
Zone 1:
    Total: 6412

$ sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
net.netfilter.nf_conntrack_count = 18422
net.netfilter.nf_conntrack_max = 262144

$ conntrack -S | head -n 2
cpu=0   found=190214 invalid=42 ignore=0 insert=0 insert_failed=0 drop=0 early_drop=0 error=0 search_restart=12
cpu=1   found=184920 invalid=31 ignore=0 insert=0 insert_failed=0 drop=0 early_drop=0 error=0 search_restart=9

$ ovs-appctl coverage/show | grep -E 'upcall|rev_|datapath_drop' | head -n 6
dpif_upcall_flow_limit_hit     0.0/sec     0.000/sec        0.0000/sec   total: 0
rev_reconfigure                0.0/sec     0.000/sec        0.0000/sec   total: 4
rev_flow_table                 0.2/sec     0.150/sec        0.1200/sec   total: 19402
```

把目光集中在 `conntrack -S` 的 `insert_failed`、`drop`、`early_drop` 以及 `coverage/show` 里那三列实时速率上（五秒、一分钟、一小时平均值）。面对 `conntrack` 时一定要避开三个常见陷阱：第一，千万别看到 `Total: 18422` 条就惊慌失措，活跃并发连接多时条目多本来就是正常的；第二，真正危险的是 `nf_conntrack_count` 贴近 `nf_conntrack_max` 上限，一旦表满新连接会被直接丢弃，`insert_failed` 和 `drop` 跟着跳涨，业务上表现为「偶尔连不上、重试一下又好了」的间歇性故障（具体容量规划与调优要按峰值连接数留余量、评估内核 Slab 内存消耗并配水位告警，详见 [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|04 安全组、conntrack、NAT 与连接异常]]）；第三，不要忽略空闲超时（例如某条长空闲 UDP 或 TCP 会话超时被清掉后，迟到的报文会被判成 `+trk+inv` 丢弃）。

而 `coverage/show` 之所以关键，是因为性能排障必须看增长率而不是静态累计快照：一个运行了一年的节点上 `missed` 累计数看起来一定很大，只有像 `dpif_upcall_flow_limit_hit` 每秒新增速率飙升，才证明此刻慢路径真的在过载。

为了让你把前面反复强调的「三种流」和「四类性能瓶颈」彻底刻进肌肉记忆，我整理了下面两张核心对照表。

| 名称 | 所在层级与查看命令 | 存的到底是什么 | 数量级特征 | 它能回答什么问题 |
| :--- | :--- | :--- | :--- | :--- |
| OpenFlow 流表条目 | 用户态控制面（`ovs-ofctl dump-flows -O OpenFlow13`） | 完整的分层匹配规则与动作设计意图 | 多（常达数千至上万） | 按控制面设计，这颗包「应该」怎么走 |
| `datapath` `megaflow` 流 | 内核/DPDK 快路径缓存（`ovs-appctl dpctl/dump-flows -m`） | 经用户态合并通配后的实际转发终态动作 | 少（按活跃流形态，常数百至数千） | 在此刻数据面上，这颗包「实际」怎么走 |
| `conntrack` 连接跟踪条目 | 内核有状态表（`dpctl/ct-stats-show`、`conntrack -L`） | 按 `zone` 隔离的五元组状态与 NAT 映射 | 按活跃连接数（受 `nf_conntrack_max` 限制） | 这条连接当前处于新建、已建立还是无效状态 |

| 典型性能瓶颈 | 业务侧症状 | 核心只读证据 | 优先处置方向 |
| :--- | :--- | :--- | :--- |
| 缓存命中率低 / `upcall` 拥塞 | 建连偶发超时、短连接吞吐暴跌 | `dpctl/show` 中 `missed` 高或 `lost > 0` | 分析随机源端口/扫描流量，核查 `handler` 线程 CPU |
| `conntrack` 容量触顶 | 间歇性建连失败、NAT 报错 | `nf_conntrack_count` 贴近 `max`，`insert_failed`/`drop` 涨 | 排查连接泄漏，评估内存后扩容上限并配水位告警 |
| OpenFlow 流表臃肿 / `revalidator` 慢 | 变更生效慢、`ovs-vswitchd` CPU 高 | `upcall/show` 中 `dump duration` 飙高、规则数过大 | 合并冗余安全组规则、按地址组收敛或评估迁移 OVN |
| 核与中断分布不均 | 整机 CPU 很低但单虚机/单宿主机打满 | `top -H -p $(pidof ovs-vswitchd)`、`/proc/interrupts` | 开启 RSS/RPS 与网卡多队列，均衡 IRQ 亲和性 |

最后，我们把这一整篇的全部工具串起来，面对线上「流表看起来全对、但 `vm-1` 流量依然不通」的现场，按下面这张五步分层定位图推进，绝不会再在同一个面上死磕两小时：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S0["现象：vm-1 流量异常，但肉眼看流表似乎正确"] --> S1["步骤 1：核对对象锚点<br/>ovs-vsctl list interface 确认 MAC / ofport=5 / tag=1"]
    S1 --> S2{"步骤 2：控制面仿真<br/>ovs-appctl ofproto/trace 是否放行并指向正确端口？"}
    S2 -->|"被 drop 或走错端口"| A2["设计意图问题：<br/>按跳转链查 priority、动作顺序与 Neutron Agent 同步"]
    S2 -->|"放行且目标正确"| S3{"步骤 3：核对快路径缓存<br/>dpctl/dump-flows -m 动作与 trace 一致吗？"}
    S3 -->|"动作不一致或指向旧口"| A3["缓存未失效：<br/>观察 used 超时等待 revalidator；必要时审批后清理单流"]
    S3 -->|"动作一致"| S4{"步骤 4：核查状态与计数<br/>ct-stats-show / conntrack -S 有无 drop 或 +inv？"}
    S4 -->|"有 drop / +inv"| A4["状态层问题：<br/>查安全组漏 commit、zone 错误、超时或表满"]
    S4 -->|"全正常"| S5["步骤 5：跳出 OVS 本身<br/>回到 01 篇分段法查 qbr、ens3f0 卸载与对端 cmp-02"]

    classDef step fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef res fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class S0,S1,S5 step
    class S2,S3,S4 dec
    class A2,A3,A4 res
```

图 5 「流表看似正确却流量异常」的 OVS 五步分层定位流程

如上图所示，真正成熟的 OVS 排查从来不是「背住十条命令通读流表」，而是每一步只回答一个非此即彼的问题：先确认看没看对虚机和 `ofport`，再用 `ofproto/trace` 把控制面意图彻底测清，接着用 `dpctl/dump-flows -m` 核实内核快路径是不是真按意图在跑，再查 `conntrack` 状态表有没有表满或 `+inv`，如果四关全过，就果断按上一篇的分段法离开 `cmp-01` 的 OVS 去查物理口和对端 `cmp-02`。

**把单次「查流表」升级成「核锚点、验控制面、查缓存、看状态」四步流程，才能彻底避开只盯一个面瞎猜。** 为了方便事后复盘与交接，每次 OVS 排查结束后建议固定留下一份极简的四要素记录，把现场证据锁死在纸面上：

```text
[锚点映射] vm-1 (10.10.10.11 / fa:16:3e:11:11:11) -> qvoa1b2c3d4-11 -> br-int ofport=5, tag=1
[控制面]   ofproto/trace (ct=trk,new) -> table=73 命中放行，但动作缺少 ct(commit)
[数据面]   dpctl/dump-flows -m -> 去向存在转发缓存，回程命中 ct_state(+trk+inv) -> drop
[状态表]   nf_conntrack_count=18422/262144 (7.0%), insert_failed=0, drop=0
```

只看这四行记录，哪怕你明天请假休息，接班同事也能在十秒钟内读懂「表没满、端口没看错、就是 `table=73` 漏写 `commit` 导致回包变 `+inv` 丢弃」这条完整因果链，而不用再登录机器从头跑一遍命令。

动笔收尾前，再提醒你四条很容易在跨环境套用时踩空的边界：第一，不同 OVS 版本及后端（内核 `openvswitch.ko` vs 用户态 `DPDK netdev`）的流水线编号和命令输出差异较大，排查前先用 `ovs-vswitchd --version` 核对版本；第二，每次排查结束后尽量按上面模板记下四份证据，方便将高频隐患整理成自动巡检判据（比如 `lost > 0` 或 `nf_conntrack_count / nf_conntrack_max > 80%` 告警）；第三，当遇到反复出现的 `ovs-vswitchd` 高占用时，始终坚持「先看缓存命中率与 `upcall`，再看 `conntrack` 水位，再精简流表，最后调多核中断亲和性」的由软到硬顺序，切忌一上来就盲目重启 OVS 服务——重启不仅会瞬间抹掉现场证据，还会把内存中全部 OpenFlow 流表一并清空；第四，记住「OVS 只是数据面的一环」，如果锚点、控制面仿真、快路径缓存和状态表全都没有异常，就果断回到上一篇的分段法，继续向物理网口和对端宿主机取证，别在一座本身清白的网桥里耗费一整晚。

## 总结

在今天这篇文章中，我为你详细讲解了 Open vSwitch 内部最核心的三层对象模型与三套转发机制，并继续沿着 `cmp-01` 上的 `vm-1` 与 `cmp-02` 上的 `vm-2`，完整追踪了一颗报文如何从 `ofport=5` 穿过 OpenFlow 多表流水线、通过 `upcall` 生成内核 `megaflow` 通配缓存、借助 `recirculation` 完成解封装与 `conntrack` 送检，最终落到 `vxlan_sys_4789` 发往对端宿主机。

回顾全文，其实只需要牢牢钉住两个底层认识：第一，控制面流表回答「应该怎么走」，数据面 `megaflow` 回答「实际怎么走」，`conntrack` 回答「连接是什么状态」，三者的数量、形态、淘汰时机和统计同步节奏本来就不同，只盯着其中一张表排查必定误判；第二，先把 `MAC / iface-id / ofport / tag` 这条锚点链建立稳妥，再用 `ofproto/trace` 零风险仿真控制面、用 `dpctl/dump-flows -m` 核对真实快路径、用 `dpctl/ct-stats-show` 与 `coverage/show` 盯紧水位和变化速率，同时严守跨版本核实后端模式（`system` 与 `netdev`）的纪律，绝大多数曾经令人头疼的 OVS「玄学故障」都能在几分钟里现出原形，而绝不需要靠盲目重启 `ovs-vswitchd` 去撞大运。

讲透了路径和转发决策之后，接下来我们要直面云网络排障中辨识度最高、却又最容易被当成应用 Bug 或带宽不足的另一大类问题：为什么 SSH 登录畅通无阻、`ping` 默认小包延迟不到半毫秒，可一执行 `ls -la` 或者拉取大文件就立刻卡死在 `0%` 呢？在下一篇文章 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络——VXLAN-Geneve、MTU 与分片]] 中，我会带你逐字节拆开 VXLAN 和 Geneve 头部，用真实的 `1422` 与 `1423` 探测实验讲透封装开销、路径 MTU 黑洞、内外层分片放大以及硬件卸载之间的隐秘交互。

## 参考资料

1. Ben Pfaff et al., *The Design and Implementation of Open vSwitch* (USENIX NSDI '15): https://www.usenix.org/conference/nsdi15/technical-sessions/presentation/pfaff
2. Open vSwitch Official Documentation, *Open vSwitch Design & Megaflows*: https://docs.openvswitch.org/en/latest/topics/design/
3. Open vSwitch Official Documentation, *Conntrack Integration & `ct()` Actions*: https://docs.openvswitch.org/en/latest/tutorials/ovs-conntrack/
4. Open vSwitch Manual Pages, `ovs-ofctl(8)`, `ovs-actions(7)`, `ovs-vswitchd(8)`: https://docs.openvswitch.org/en/latest/ref/
5. OpenStack Official Documentation, *Native Open vSwitch Firewall Driver*: https://docs.openstack.org/neutron/latest/admin/config-ovsfwdriver.html
6. Linux Kernel Documentation, *Netfilter Connection Tracking Sysctls (`nf_conntrack`)*: https://www.kernel.org/doc/html/latest/networking/nf_conntrack-sysctl.html
