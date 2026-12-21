---
title: "15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF"
date: 2026-12-16
tags: [Kubernetes, 云原生, 网络, eBPF]
keywords: [CNI, Flannel, VXLAN, host-gw, Calico, BGP, RouteReflector, Cilium, MTU, IPAM]
aliases: [Kubernetes网络模型与CNI跨主机通信, Flannel与Calico与Cilium原理]
---

# 15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF

**摘要：**

搞明白单机容器靠 `Network Namespace`、`veth pair` 与 `Linux Bridge` 联通网络之后，跨节点编排立刻面临下一个现实难题：分布在不同宿主机上的 Pod，如何在底层物理交换机对容器网段一无所知的前提下直接互通。本文沿着「Kubernetes 三大网络基本假设 → CNI 无状态管道契约与 IPAM 流派 → Flannel VXLAN 与 host-gw 逐跳推演 → Calico BGP 动态路由与按需封包 → Cilium eBPF 快速路径 → Overlay MTU 减法与小包通大包断定位」这条因果链，为你彻底讲透跨主机容器网络的设计哲学与数据面实现。文章先用端口冲突、连接跟踪表爆炸、分布式成员发现错乱、IP 地址规划瓶颈与身份失真等反事实推演立住网络模型底线，明确宿主机三条内核转发基线参数；随后拆解 CNI `ADD`/`DEL`/`CHECK` 契约、`.conflist` 正逆序插件链、部分失败逆向回滚与字典序单赢家坑，并对比 `host-local` 与 `calico-ipam` 的块借调开销；接着借助两台真实宿主机的 `ip route`、`ip neigh` 与 `bridge fdb` 输出逐跳还原 Flannel 封包与三层路由细节，剖析 Calico `Felix`/`BIRD`/Route Reflector 与 Cilium `XDP`/`TC`/`host-routing`、`BPF Map` 与 `Security Identity` 如何打破链表规模瓶颈，最后落到多层叠加封装的字节减法账本与 `ping -M do` 分段排障方法论。

## 为什么跨主机容器网络绕不开「三大基本假设」

今天我和你分享的主题是：Kubernetes 网络模型的设计基石，以及 Flannel、Calico 和 Cilium 这三代主流 CNI 插件是如何实现容器跨主机通信的。

在前面 [[云原生/容器运行时与镜像原理/05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面|单机容器网络]] 这篇文章里，我们曾经用纯手工的 Linux 命令拼出过单机容器互联网络：通过 `veth pair` 穿透隔离的 `Network Namespace` 边界，把留在宿主机那一侧的网线插进 `cni0` 网桥，再靠 `MASQUERADE` 完成出网通信。

不过，一旦我们从单台测试机迈入多节点 Kubernetes 集群，这套单机方案立刻就会撞上一堵绕不过去的墙。

想象这样一个再常见不过的场景：节点 `Node 1` 的物理网卡 IP 是 `10.168.0.2`，它上面的网桥 `cni0` 管理着 `10.244.1.0/24` 网段，跑着业务 `Pod A`（IP 为 `10.244.1.2`）；而另一台物理机 `Node 2` 的网卡 IP 是 `10.168.0.3`，它上面的网桥管理着 `10.244.2.0/24` 网段，跑着数据库 `Pod B`（IP 为 `10.244.2.3`）。

当 `Pod A` 尝试直接连接 `10.244.2.3` 时，数据包顺利穿过 `veth` 来到 `Node 1` 宿主机，可 `Node 1` 查遍本地路由表既找不到 `10.244.2.0/24` 这个网段，机房里的物理三层交换机也只认识 `10.168.0.0/24` 宿主网段而根本不知道 `10.244.x.x` 藏在哪个机柜，结果包要么走默认网关被直接丢弃，要么被发往公网石沉大海。

其实早在 2014 年 Kubernetes 项目刚刚立项时，如何让不同机器上的容器互相说话，就已经成了整个容器编排生态最大的分歧点。

彼时 Docker 默认采用的是「单机网桥加宿主机端口映射」的妥协方案：每个容器拿着宿主机私有的 `172.17.0.x` 地址，对外必须通过 `docker run -p 8080:80` 在宿主机 `iptables` 上做一条 DNAT 端口映射，其他机器想访问它就必须去连「宿主机 IP + 映射端口」。

如果你只在一台笔记本电脑上起两个服务，这种方案显得轻巧直观；可一旦把它放进成百上千台服务器组成的分布式集群里，立刻就会引爆三场灾难。

第一场灾难叫作宿主机端口冲突地狱：假如业务镜像都默认监听 `80` 端口，那么哪怕一台物理机有 `64` 核 CPU 空闲，只要端口映射占用掉宿主机 `80` 端口，同一台机器上就再也放不下第二个实例；如果你强迫调度器每次都动态分配随机宿主端口，那么上游所有微服务又必须跟着去维护一套极易失步的「动态端口映射表」，应用的调度自由度瞬间归零。

第二场灾难则是网络端到端透明性的彻底撕裂：在跨主机端口映射模式下，数据包经过源宿主机出网时必须做 SNAT 伪装，目的容器看到的客户端源 IP 全变成了来源宿主机的物理 IP，不仅基于客户端真实地址的安全策略、限流与审计日志全部失效，像 ZooKeeper、etcd、Kafka 这类需要在通信协议里互相交换「自身声明地址」的分布式系统更会因为内外看到两个不同 IP 而彻底罢工（包括基于 mTLS 证书 SAN 扩展校验地址的握手也会直接失败）。

第三场灾难则是内核连接跟踪资源的无谓消耗：宿主机强行替所有跨节点容器流量执行有状态的 NAT 转换，在高并发微服务短连接下会迅速撑爆宿主机内核的 `nf_conntrack` 状态表，引发莫名其妙的新建连接丢包。

带着 Google Borg 与 Omega 系统十年踩坑攒下来的经验，Kubernetes 设计团队非常坚决地拒绝了这种把基础设施复杂度甩给应用的做法，并在架构设计之初立下了贯穿整个网络体系的三条基本假设：

1. 集群里的每一个 Pod 都必须拥有一个全集群唯一且可路由的独立 IP 地址（即 IP-per-Pod 模型，同一个 Pod 内的多容器通过 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|Infra 容器]] 共享这唯一一份网络栈）。
2. 所有 Pod 之间无需依赖任何网络地址转换（NAT），就可以直接通过彼此的真实 Pod IP 互相通信，无论它们落在同一台宿主机还是跨机房的不同宿主机上。
3. 集群里任意一台宿主机（Node）上的节点代理进程与全部 Pod 之间，也同样不需要经过 NAT 就可以直接通过 IP 互通，并且 Pod 自己看到的本地 IP 与外部观察到的它的 IP 必须完全一致。

**Kubernetes 网络模型的全部核心，就是用集群扁平三层拓扑把每个 Pod 还原成一台独立的虚拟主机，从而彻底消灭宿主机端口冲突与地址翻译失真。**

你可以用反事实推演来验证这三条假设的分量：如果破坏第一条，编排调度会退化成端口抢占；如果破坏第二条允许跨主机 Pod 互访走 SNAT，高并发下宿主机 `nf_conntrack` 连接跟踪表会迅速被打爆，后续我们要讲的 `NetworkPolicy` 身份隔离也会失去根基；而如果破坏第三条让宿主机无法直连 Pod IP，那么 `kubelet` 就发不出存活探针和就绪探针，整个节点的健康状态机都会瘫痪。

需要明确的是，这三条基本假设并不是在否定一切 NAT：当 Pod 需要访问集群外部公网地址（例如 `203.0.113.20`）时，物理互联网不可能认识私有的 `10.244.x.x` 地址，此时在宿主机物理出口执行一次 `MASQUERADE` 源地址伪装是完全合法且必需的；真正被禁止的，是集群内部「Pod 与 Pod 之间」以及「Node 与 Pod 之间」的地址转换。同时这三条假设也对集群架构师提出了前期 CIDR 地址规划的硬性约束：集群分配给 `kube-controller-manager` 的总网段 `--cluster-cidr`（比如 `10.244.0.0/16`）与每台节点切分的掩码大小 `--node-cidr-mask-size`（默认 `/24`，每节点最多提供约 `254` 个 Pod 地址）一旦在初始化阶段定死，后续扩容百节点大集群或者跑起高密度微服务节点时就很难无痛重构；如果某台高配物理机能跑三百个微容器而节点子网却早早耗尽，调度器照样会因为 Pod IP 配额枯竭把新副本挡在 `Pending` 状态之外（而云上 ENI 弹性网卡模式还会受到单台宿主机可挂辅助私网 IP 数量的硬件配额上限约束）。

不仅如此，要让这三条假设在任何 Linux 节点上真正运转起来，宿主机自身还必须满足三条不可动摇的内核网络基线参数：

```bash
[root@node1 ~]# sysctl net.ipv4.ip_forward net.bridge.bridge-nf-call-iptables net.ipv4.conf.all.rp_filter
net.ipv4.ip_forward = 1
net.bridge.bridge-nf-call-iptables = 1
net.ipv4.conf.all.rp_filter = 2
```

上面这三条参数各自守着一道致命关卡：第一行 `ip_forward = 1` 赋予宿主机在物理网卡与容器网桥之间做三层路由转发的权力（许多企业安全合规基线脚本重启后把它刷成 `0`，直接导致「同节点通、跨节点全断」）。

第二行 `bridge-nf-call-iptables = 1` 依赖内核模块 `br_netfilter`，它把原本停留在二层交换的网桥帧强行拉入三层 Netfilter 钩子链过一遍，保证同节点 Pod 访问 `Service` 时能触发规则改写或安全拦截。

第三行则把多网卡宿主机上的反向路径过滤 `rp_filter` 从严格的 `1` 调成宽松模式 `2`：如果宿主机同时插着业务网卡和管理网卡且默认路由走向另一张卡，严格模式 `1` 一旦发现入站数据包源 IP 的最优回程路由出口跟收包网卡不一致，就会直接把合法的跨机回包当成 IP 欺骗包静默丢弃。

## CNI 规范：用无状态管道契约把网络实现解耦出去

理解了三大基本假设之后，一个很自然的问题紧接着就冒出来了：既然跨主机互通如此重要，Kubernetes 项目为什么不干脆像管理进程、调度那样，直接在 `kubelet` 代码里内置一套统一的跨主机网络驱动，非要大费周章搞出一套名叫 CNI（Container Network Interface，容器网络接口）的外部插件标准呢？

答案其实藏在数据中心基础设施极度碎片化的现实里。

同样一份 `kubelet` 二进制程序，明天可能跑在公有云 AWS 或阿里云的 VPC 弹性网卡上，后天可能跑在金融企业支持 BGP 的裸金属物理机房里，再往后还可能跑在边缘侧只能依靠静态隧道的弱网虚拟机上。把这些千差万别的网络驱动统统编译进 Kubernetes 主干仓库，不仅会让每次版本升级都变成内核兼容性的噩梦，还会彻底堵死第三方 SDN 与硬件加速厂商的接入之路。

更关键的是，早在 2015 年，容器社区围绕网络接口标准还爆发过一场路线之争：Docker 阵营力推集成在 `libnetwork` 里的 CNM（Container Network Model，容器网络模型），要求所有插件以常驻守护进程形态运行，通过复杂的 HTTP REST API 与容器引擎同步沙箱和端点状态；而 CoreOS 与 Kubernetes 社区则联合推出了极度克制的 CNI 规范。

两者的分野极其鲜明：CNM 试图把「网络」和「端点」建造成强绑定的有状态对象，而 CNI 则彻底回归了 Unix 管道哲学——**CNI 插件根本不是一个常驻内存的守护进程，它只是一个静静躺在宿主机 `/opt/cni/bin/` 目录下的普通可执行二进制文件，用完即走、不留任何进程状态。**

在正式拆解契约之前，你必须先把一个在运维口头交流里经常混淆的边界彻底分清：像 `calico-node`、`flanneld` 或 `cilium-agent` 这种以 `DaemonSet` 形式长驻节点的 Pod，它们严格来说属于插件的「控制面代理」，专门负责监听集群变化、同步全网路由表并把本机环境写入磁盘；而真正被 `containerd` 在拉起或销毁 Pod 时执行的，是躺在 `/opt/cni/bin/` 里的独立二进制程序。

这种切分带来的最大红利是极致的故障隔离：哪怕节点上的控制面 `DaemonSet` 正在升级重启甚至临时 OOM 挂掉，已经配通的 Pod 网络依托内核数据结构毫发无损，而只要 `/opt/cni/bin/` 里的二进制文件还在，新旧 Pod 的基础调度与回收甚至也能不受阻塞。

具体到调用时机上，当 `kubelet` 调用 CRI 的 `RunPodSandbox` 接口在节点上拉起 `pause` 容器并创建出空白的 `Network Namespace` 之后，`containerd` 内部内置的 CNI Manager 会先按目标命名空间路径加一把内存级互斥锁（防止高并发扩容时多个 `ADD` 并发抢锁撕裂内核状态），随后按照严格的字典序扫描 `/etc/cni/net.d/` 目录，读取配置并按下面这套标准契约把网络配置托付给插件执行。

```bash
# containerd 调用 CNI 插件的等效底层执行方式
$ CNI_COMMAND=ADD \
  CNI_CONTAINERID=8f4c2a1b9e012d34 \
  CNI_NETNS=/var/run/netns/cni-7b2e91a0 \
  CNI_IFNAME=eth0 \
  CNI_PATH=/opt/cni/bin \
  CNI_ARGS="IgnoreUnknown=1;K8S_POD_NAMESPACE=default;K8S_POD_NAME=web-0" \
  /opt/cni/bin/flannel < /etc/cni/net.d/10-flannel.conflist
```

仔细看上面这条命令里的输入输出分工，整套 CNI Spec v1.0 规范其实只规定了四组核心元素：

第一组是以 `CNI_COMMAND` 为首的六个环境变量：`CNI_COMMAND` 指明当前动作类型，最核心的是 `ADD`（为沙箱接通网卡与路由）、`DEL`（清理网卡并释放 IP）和 `CHECK`（只读探活核对网络基线是否被篡改，CNI 0.4.0 起引入），外加用于版本协商的 `VERSION`；`CNI_NETNS` 指向目标 `pause` 沙箱的命名空间路径；`CNI_IFNAME` 在 Kubernetes 里几乎固定传入 `eth0`。

第二组是通过标准输入（`stdin`）喂给插件的 JSON 配置文本，其中既允许写单个插件的 `.conf`，也支持现代集群更常用的插件链 `.conflist`：

```json
{
  "cniVersion": "1.0.0",
  "name": "cbr0",
  "plugins": [
    {
      "type": "flannel",
      "delegate": {
        "hairpinMode": true,
        "isDefaultGateway": true
      }
    },
    {
      "type": "portmap",
      "capabilities": { "portMappings": true }
    },
    {
      "type": "bandwidth",
      "capabilities": { "bandwidth": true }
    }
  ]
}
```

第三组是通过标准输出（`stdout`）返回的 JSON 结果结构，或者在失败时打印包含标准数值错误码的结构化 JSON：

```json
{
  "cniVersion": "1.0.0",
  "interfaces": [
    { "name": "cni0", "mac": "0a:58:0a:f4:01:01" },
    { "name": "veth3c9a12", "mac": "76:8a:11:4d:02:90" },
    { "name": "eth0", "mac": "0a:58:0a:f4:01:02", "sandbox": "/var/run/netns/cni-7b2e91a0" }
  ],
  "ips": [
    { "interface": 2, "address": "10.244.1.2/24", "gateway": "10.244.1.1" }
  ],
  "routes": [
    { "dst": "0.0.0.0/0", "gw": "10.244.1.1" }
  ]
}
```

读懂这组响应的关键在于 `ips[0].interface: 2` 这个数组下标索引：它精准标明了 `10.244.1.2/24` 这个 IP 地址被配在了 `interfaces` 列表下标为 `2` 的设备——也就是沙箱内的 `eth0` 上；`containerd` 拿到这份输出后立刻回填给 `kubelet`，`kubelet` 再把 `10.244.1.2` 写入 Pod 的 `status.podIP` 字段。

第四组则是把地址分配与连通性彻底解耦的 IPAM（IP Address Management，IP 地址管理）子插件契约。由于 CNI 二进制用完即退，内存里存不下任何「上一次分给了谁」的账本，因此所有 IP 分配状态必须完全外部化，业界由此衍生出三种工程流派：

- `host-local` 流派：直接在宿主机本地磁盘 `/var/lib/cni/networks/<网络名>/` 下按已分 IP 建文本文件写入容器 ID（靠 `flock` 文件锁防重），要求上层预先给每个节点切死互不重叠的静态子网，速度达到毫秒级，但一旦节点磁盘 IO 阻塞会卡住建 Pod 且不能跨节点借调空余地址；更隐蔽的风险在于 `kubelet` 异常崩溃或磁盘满时，如果遗留了没清理掉的 IP 锁文本文件而缺乏兜底 GC，久而久之会把这台节点的本地 IP 池慢慢蚕食精光。
- `calico-ipam` 全局流派：把分配账本放进 etcd 或 Kubernetes CRD 里，按默认 `/26`（`64` 个地址）的 `Block` 为单位预借给各节点，并在单节点满载时允许向邻居节点跨块借调单 IP（如果开启了允许跨块借调，被借走的零散 IP 只能被迫向全网额外通告一条单独的 `/32` 主机路由而非紧凑的 `/26` 块聚合，集群一高就会引发节点路由表膨胀），兼顾了全局均衡与路由聚合，但在节点数量远大于 Pod 密度时按块占位会有地址浪费。
- `whereabouts` 与云厂商 ENI 流派：前者适合裸金属或多网卡 `Multus` 场景，直接利用 Kubernetes CRD 的 `ResourceVersion` 乐观锁配合后台 GC 回收实现去中心化全局分配；后者则是 AWS EKS 或阿里云 Terway 等直接向云平台 API 申领辅助网卡与辅助私网 IP 塞进 Pod，从而与 VPC 底层路由天然对齐。

由于 CNI 遵循纯粹的无状态管道协议，当线上出现 Pod 集体卡死在 `ContainerCreating` 且事件里只有一句模糊的 `networkPlugin cni failed to set up pod` 时，你甚至完全不用重装 `kubelet`，直接用几条本地命令就能把插件二进制拎出来单独复现问题：

```bash
# 手工脱离 kubelet 仿真调用 CNI 插件，直接捕获 Panic 或详细错误码
$ ip netns add debug-cni-ns
$ CNI_COMMAND=ADD CNI_CONTAINERID=debug-999 CNI_NETNS=/var/run/netns/debug-cni-ns \
  CNI_IFNAME=eth0 CNI_PATH=/opt/cni/bin /opt/cni/bin/bridge < /tmp/debug-cni.json
$ ip netns exec debug-cni-ns ip addr show
$ CNI_COMMAND=DEL CNI_CONTAINERID=debug-999 CNI_NETNS=/var/run/netns/debug-cni-ns \
  CNI_IFNAME=eth0 CNI_PATH=/opt/cni/bin /opt/cni/bin/bridge < /tmp/debug-cni.json
$ ip netns del debug-cni-ns
```

通过上面这套手工仿真流程，插件是不是少了动态链接库、IPAM 锁文件是不是残留损坏或者网段配置是不是重叠（错误码 `7` Invalid config），都会一字不差地打在终端标准输出里。

不过，这套看似极简的管道协议里还藏着三条非常容易在生产排查中踩中的工程契约，必须提前说清。

第一条是 `.conflist` 插件链的正逆序规则。下面这张图展示了多个单一职责小插件是如何像剥洋葱一样协作的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph ADD["ADD 执行流：正序传递 prevResult"]
        direction LR
        A1["1. flannel / bridge<br/>创建 veth 与分配 IP"] -->|"stdout 作为 prevResult"| A2["2. portmap<br/>配置 hostPort DNAT"] -->|"stdout 作为 prevResult"| A3["3. bandwidth<br/>挂载 TC 速率限制"]
    end

    subgraph DEL["DEL 执行流：严格逆序清理"]
        direction RL
        D3["1. bandwidth<br/>拆除 TC 队列规则"] --> D2["2. portmap<br/>清除 iptables 映射"] --> D1["3. flannel / bridge<br/>拔除 veth 并释放 IPAM"]
    end

    classDef add fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef del fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class A1,A2,A3 add
    class D1,D2,D3 del
```

图 1 CNI 插件链（.conflist）在 ADD 正序装配与 DEL 逆序清理中的不对称调用顺序

如上图所示，执行 `ADD` 时必须从前到后正序执行，主插件（如 `bridge`、`calico`）先建好网卡并分好 IP，把输出作为 `prevResult` 喂给后面的 `portmap` 和 `bandwidth` 插件去加规则；而执行 `DEL` 清理时必须严格反着来，先拆限速与端口映射再拔网卡释放 IP，否则后面的插件面对一个已经被删掉的接口就会报错中断。这里还有一条很容易引发资源慢性泄漏的失败回滚原则：假如插件链一共有三步，第一步 `flannel` 成功分出 IP 并建好 `veth`，可第二步 `portmap` 因为宿主机端口冲突返回失败，容器运行时绝不能直接报错走人，而必须立刻按逆序对已经成功的那一步主插件补发一次 `DEL` 撤销，否则被占住的 IP 租约与宿主机残留 `veth` 就会彻底沦为无人认领的孤儿资产。

第二条是 `DEL` 的宽容幂等性铁律。在节点意外断电、磁盘故障或进程崩溃后，`kubelet` 很可能在一个连 `ADD` 都没跑完的半成品沙箱上调用 `DEL`；CNI 规范强制要求哪怕要删的 `eth0` 或 IP 租约记录早就没了（或者找不到对应的命名空间，即错误码 `3` Container unknown），插件在 `DEL` 模式下也必须返回退出码 `0` 视作成功。一旦某款三方插件在这里抛出报错，`kubelet` 就会陷入无限重试，Pod 就会永久卡死在 `Terminating` 状态；同时对于并发抢锁冲突（如 `host-local` 文件锁争用或远端 API 乐观锁冲突），插件应返回标准错误码 `11`（Try again later）触发运行时指数退避重试。

第三条是 `/etc/cni/net.d/` 目录的「单赢家字典序陷阱」。`containerd` 扫描该目录时只会按 ASCII 字符排序挑出排在第一位的 `.conflist` 或 `.conf` 文件生效，其余文件会被完全忽略；如果你把集群从 Flannel 迁往 Calico 却忘了删掉老节点残留的 `10-flannel.conflist`，而新配置又叫 `20-calico.conflist` 或前缀一致只差后缀，就会出现新节点走 Calico、老节点偷偷继续跑 Flannel 的集群分裂事故。

## Flannel 逐跳实战：从 VXLAN 隧道到 host-gw 纯三层路由

把 Kubernetes 三大网络假设和 CNI 管道契约立住之后，我们终于可以进入正题，看一看真实的网络插件究竟是怎么把两条隔离的宿主机网桥缝进同一个扁平网络里的。

一切跨主机网络方案的起点，都是 CoreOS 主推的 Flannel 项目。你需要先分清它内部的两个分工部件：运行在每个节点上的常驻 `DaemonSet` 进程 `flanneld` 负责监听集群节点变化、抢占并登记节点分配到的子网（写入 `/run/flannel/subnet.env`）、再往宿主机内核灌入跨机路由和隧道表项；而真正被 `containerd` 调用的 `/opt/cni/bin/flannel` 二进制程序本身并不操作网卡，它只是读出 `subnet.env` 的子网范围与 MTU，再转手委托标准 `bridge` 和 `host-local` 插件把 Pod 的 `veth` 焊到本机 `cni0` 网桥上。

在 Flannel 的历史演进里出现过 UDP、VXLAN 和 `host-gw` 三种代表性后端。

早期的 UDP 模式虽然用最朴素的 `flannel0` TUN 虚拟设备实现了跨主机互通，但因为每发一个跨主机 IP 包都要经历「容器入 `cni0` → 进内核 `flannel0` 拷贝到用户态 `flanneld` → `flanneld` 封装 UDP `8285` 报文再 `sendto()` 拷贝回内核」整整两轮用户态与内核态切换（算上对端收包一共四次上下文切换与四次内存拷贝），引发 CPU TLB 缓存频繁失效，在万兆网卡下吞吐直接跌到原生线速的四分之一，如今早已退出生产历史舞台。

因此，现代系统级网络编程有一条黄金准则：**尽可能减少用户态到内核态的数据拷贝和上下文切换，把封包、查表与转发的热路径全部下沉到 Linux 内核态里完成。**

遵循这条原则，Flannel 的主流默认后端把隧道下沉到了 Linux 内核原生支持的 VXLAN（Virtual Extensible LAN，RFC 7348）模块。启动时，`flanneld` 会通过 Netlink 在宿主机内核创建出一条类似下面命令生成的虚拟隧道端点接口：

```bash
# flanneld 通过 Netlink 创建 flannel.1 VTEP 设备的等效内核参数
$ ip link add flannel.1 type vxlan id 1 dstport 8472 local 10.168.0.2 nolearning dev eth0
$ ip addr add 10.244.1.0/32 dev flannel.1
$ ip link set flannel.1 up
```

盯着上面参数里那个至关重要的 `nolearning` 标志：在传统物理数据中心里，VXLAN 交换机要靠多播泛洪去「打听」虚拟 MAC 藏在哪台宿主机背后；可在上千台节点的集群里泛洪组播简直是广播风暴灾难，更现实的是 AWS、阿里云等公有云 VPC 底层直接封杀了多播报文。加上 `nolearning` 之后，内核彻底放弃广播自学习，把全网节点信息与映射关系全部交由控制面的 `flanneld` 确定性地下发。

为了让你彻底看透每一跳到底查了哪张表、改了哪个字段，我们直接摆出两台真实的 Kubernetes 节点现场环境：

- 宿主机 `Node 1`：物理网卡 `eth0` IP 为 `10.168.0.2`，MAC 为 `52:54:00:11:22:02`；本机分配的 Pod 子网为 `10.244.1.0/24`（`cni0` 网关地址 `10.244.1.1`），跑着发起方 `Pod A`（IP `10.244.1.2`）；本机隧道口 `flannel.1` 的 IP 为 `10.244.1.0`，MAC 为 `12:9a:3c:00:a1:11`。
- 宿主机 `Node 2`：物理网卡 `eth0` IP 为 `10.168.0.3`，MAC 为 `52:54:00:11:22:03`；本机分配的 Pod 子网为 `10.244.2.0/24`（`cni0` 网关地址 `10.244.2.1`），跑着目标端 `Pod B`（IP `10.244.2.3`）；本机隧道口 `flannel.1` 的 IP 为 `10.244.2.0`，MAC 为 `5e:f8:4f:00:e3:37`。

现在，`Pod A`（`10.244.1.2`）向 `Pod B`（`10.244.2.3`）发起一次 TCP 访问，数据包从 `Pod A` 的 `eth0` 穿过 `veth` 爬上 `Node 1` 的 `cni0` 网桥，由于 `10.244.2.3` 不在本机 `10.244.1.0/24` 直连子网内，数据包被上送给 `Node 1` 宿主机三层协议栈查找内核路由表。

我们立刻登录 `Node 1`，敲下三条最核心的核验命令，把内核此时的真实状态完整打印出来：

```bash
# 1. 查看 Node 1 内核主路由表
[root@node1 ~]# ip route show
default via 10.168.0.1 dev eth0
10.168.0.0/24 dev eth0 proto kernel scope link src 10.168.0.2
10.244.1.0/24 dev cni0 proto kernel scope link src 10.244.1.1
10.244.2.0/24 via 10.244.2.0 dev flannel.1 onlink

# 2. 查看 Node 1 上 flannel.1 的静态 ARP 邻居表
[root@node1 ~]# ip neigh show dev flannel.1
10.244.2.0 lladdr 5e:f8:4f:00:e3:37 PERMANENT

# 3. 查看 Node 1 上 flannel.1 的 FDB 二层转发数据库
[root@node1 ~]# bridge fdb show dev flannel.1
5e:f8:4f:00:e3:37 dst 10.168.0.3 self permanent
```

上面这三段真实输出，就是 Flannel VXLAN 能够把包精准送到对端的全部秘密武器。请你顺着下面这四跳，逐行对照输出看清数据包在内核里的变化轨迹：

第一跳是三层路由判决：在 `ip route show` 的第四行，内核命中了由 `Node 1` 上的 `flanneld` 预先写入的明细路由 `10.244.2.0/24 via 10.244.2.0 dev flannel.1 onlink`。这里 `flannel.1`（末尾的 `1` 代表 VXLAN 虚拟网络标识 `VNI=1`）就是所谓的 VTEP（VXLAN Tunnel End Point，虚拟隧道端点）设备，而 `onlink` 标志告诉内核尽管下一跳 `10.244.2.0` 与本机不共子网，依然视作直连邻居直接丢给 `flannel.1` 处理。

第二跳是封装内部二层以太网帧：内核 VTEP 既然要把原始 IP 包封装成一条虚拟二层帧送进隧道，就必须知道对端网关 `10.244.2.0` 的 MAC 地址。此时内核查 `ip neigh show dev flannel.1`，直接命中了 `flanneld` 早已静态灌入的 `10.244.2.0 lladdr 5e:f8:4f:00:e3:37 PERMANENT` 条目，于是内核顺理成章地把 `Node 2` 上 `flannel.1` 的 MAC `5e:f8:4f:00:e3:37` 填进内层以太网目的 MAC 里，造出了一帧「内部数据帧」（注意此时的内层源目 IP 依然原封不动保留着 `10.244.1.2 -> 10.244.2.3`）。

第三跳是查 FDB 转发表并套上 VXLAN/UDP/外层 IP 外壳：光知道内层 MAC 还不够，物理交换机压根不认识 `5e:f8:4f:00:e3:37` 这个虚拟网卡地址，内核必须知道这帧「特洛伊木马」该塞进 UDP 包发给哪台真实物理服务器。于是内核转头查询 `flannel.1` 挂着的 FDB（Forwarding Database）表，立刻命中了 `5e:f8:4f:00:e3:37 dst 10.168.0.3 self permanent` 这条决定命运的映射——目标宿主机正是 `10.168.0.3`（`Node 2`）。

第四跳是封装外部数据帧并由对端解包投递：拿到 `10.168.0.3` 之后，内核直接在 `flannel.1` 驱动层一口气往内部数据帧前面先后扣上 `8` 字节 VXLAN 头（标记 `Flags=0x08` 与 `VNI=1`）、`8` 字节 UDP 头（目的端口固定 `8472`，源端口则由内核提取内层五元组做哈希，以便物理机房核心交换机借助 ECMP 多路径等价路由把大流量均匀打散到多条物理网络通道上）、`20` 字节外层 IP 头（源 `10.168.0.2`、目的 `10.168.0.3`、协议号 `17`）以及 `14` 字节外层以太网头（源 MAC 为 `52:54:00:11:22:02`、目的 MAC 为 `52:54:00:11:22:03` 或下一跳网关 MAC），随后通过 `eth0` 射入物理网络。等 `Node 2` 物理网卡收到 UDP `8472` 报文后，内核识别 `VNI=1` 直接交给 `Node 2` 的 `flannel.1` 拆壳取出原始 Pod IP 包，再匹配本机 `10.244.2.0/24 dev cni0` 路由精准推进 `Pod B` 的 `eth0`。

顺便提醒一条经常被忽略的出网规则配合：当 Pod 不是访问集群内另一个 Pod，而是访问公网地址 `203.0.113.20` 时，`flanneld` 会在宿主机 `nat` 表 `POSTROUTING` 链写入 `-s 10.244.0.0/16 ! -o flannel.1 -j MASQUERADE` 这条精巧的规则。其中的 `! -o flannel.1` 排除了所有走隧道发往集群内部节点的流量（确保 Pod 间严格遵守无 NAT 原则），而一旦路由判决从物理网卡 `eth0` 离开宿主机，立刻执行动态 SNAT 伪装成宿主 IP 以确保外网回包可返回。

其实上面这套设计背后还藏着一次值得深挖的控制与内核协作契约：如果我们不在创建 `flannel.1` 时加上 `nolearning`，而是学着老式 L2 VXLAN 改用内核 `L2MISS` 和 `L3MISS` Netlink 通知机制动态触发控制面补表，首包在等用户态 `flanneld` 慢吞吞查完远端地址并写回内核前极易触发微秒到毫秒级抖动甚至首包丢弃；相反，利用 Node 对象上的 `flannel.alpha.coreos.com/backend-data` 注解把每台机器 `flannel.1` 的 MAC 广播给全集群，再由各节点 `flanneld` 提前写死成带 `PERMANENT` 标记的静态邻居与 FDB 条目，虽说换来了零查漏延迟，却也埋下了一颗暗雷——一旦 `Node 2` 异常重装系统导致 `flannel.1` 换了全新的随机 MAC，而 `Node 1` 上的 `flanneld` 还没来得及覆盖旧表项，内核依然会拿着过期的内层目的 MAC 往 `Node 2` 发 VXLAN 报文，`Node 2` 的 `flannel.1` 拆开外层 UDP 后发现内层 MAC 根本不是自己就直接静默丢包，表现为跨机访问间歇性全断。

我把上面这套在内核里完成的「路由 → 静态 ARP → FDB → VXLAN 封包」全路径画成了下面这张结构图，方便你在排障时对照每一张表检查断点。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph N1["Node 1 (物理 IP 10.168.0.2)"]
        PA["Pod A (10.244.1.2)"] -->|"veth 进网桥"| C1["cni0 (10.244.1.1/24)"]
        C1 -->|"1. 查 ip route<br/>via 10.244.2.0 dev flannel.1 onlink"| RT1["主路由表命中 flannel.1"]
        RT1 -->|"2. 查 ip neigh<br/>10.244.2.0 -> 5e:f8:4f:00:e3:37"| ARP1["内层以太帧封装完成"]
        ARP1 -->|"3. 查 bridge fdb<br/>5e:f8:4f:00:e3:37 -> dst 10.168.0.3"| FDB1["flannel.1 封装 VNI=1 + UDP 8472"]
        FDB1 -->|"外层 10.168.0.2 -> 10.168.0.3"| E1["Node 1 eth0 发出"]
    end

    E1 -->|"物理三层网络透传"| E2

    subgraph N2["Node 2 (物理 IP 10.168.0.3)"]
        E2["Node 2 eth0 收到 UDP:8472"] -->|"识别 VNI=1 剥壳还原原始 IP 包"| V2["flannel.1 (5e:f8:4f:00:e3:37)"]
        V2 -->|"命中本地路由 10.244.2.0/24"| C2["cni0 (10.244.2.1/24)"]
        C2 -->|"veth 二层单播"| PB["Pod B (10.244.2.3)"]
    end

    classDef pod fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef net fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef vtep fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class PA,PB pod
    class C1,RT1,ARP1,E1,E2,C2 net
    class FDB1,V2 vtep
```

图 2 基于路由表、静态 ARP 与 FDB 表的 Flannel VXLAN 跨主机封包全流程

从上图中不难看出一个极易被忽视的经典生产坑点：当集群扩容一台新节点 `Node 3` 时，即使 `ip route` 里已经能看到发往 `Node 3` 子网的路由，只要 `flanneld` 因镜像拉取卡顿或 Watch 延迟晚一步没把 `bridge fdb` 和 `ip neigh` 表项写全，内核发包时就会安静地因为找不到隧道目标 MAC 或宿主机 IP 而原地丢包，既不回报错也不通——所以排查 VXLAN 跨机不通时，路由、邻居表与 FDB 三者缺一不可。

不过，把每包硬加上 50 字节外壳总归要付出 CPU 封解包和有效载荷缩水的代价。如果我们把视角再切换一下：假如 `Node 1`（`10.168.0.2`）和 `Node 2`（`10.168.0.3`）本身就接在机房同一台二层物理交换机下面，彼此可以直接用物理 IP 做 ARP 寻址，那为什么还要多此一举套一层 VXLAN 隧道呢？

这就是 Flannel 另一种纯三层模式——`host-gw`（Host Gateway，主机网关）模式存在的全部理由。

切换为 `host-gw` 后，`flannel.1` 虚拟网卡会被彻底拿掉，此时我们回到 `Node 1` 再敲一遍 `ip route show`，看到的内容会变得无比干净：

```bash
[root@node1 ~]# ip route show
default via 10.168.0.1 dev eth0
10.168.0.0/24 dev eth0 proto kernel scope link src 10.168.0.2
10.244.1.0/24 dev cni0 proto kernel scope link src 10.244.1.1
10.244.2.0/24 via 10.168.0.3 dev eth0
```

盯着第四行这条 `10.244.2.0/24 via 10.168.0.3 dev eth0`，你会发现 `flanneld` 的工作方式瞬间退化成了最朴素的三层路由器：它直接把对端宿主机 `Node 2` 的物理 IP `10.168.0.3` 写成了去往 `10.244.2.0/24` Pod 子网的下一跳网关。

当 `Pod A` 发往 `10.244.2.3` 的包抵达 `Node 1` 时，内核查到下一跳是 `10.168.0.3`，于是直接通过 ARP 解析出 `Node 2` 网卡的物理 MAC 地址 `52:54:00:11:22:03` 并填进以太网外层目的 MAC 里，包头里面的三层 IP 地址全程保持原生纯净的 `10.244.1.2 -> 10.244.2.3` 经 `eth0` 一穿而出，零隧道封装、原生 1500 字节 MTU、转发吞吐直接跑满物理网卡线速。

**Flannel `host-gw` 模式的本质，是把每一台宿主机直接当成它上面所有 Pod 子网的下一跳三层网关，用物理二层可达性换取零封包的原生转发性能。**

当然，天下没有免费的午餐，`host-gw` 也紧跟着签下了一道刚性极强的物理限制：它要求所有集群节点必须处于同一个二层广播域（同一子网）内。一旦 `Node 1` 在 `10.168.1.0/24` 而 `Node 2` 跨过了三层路由器落在 `10.168.2.0/24`，那么即使 `ip route` 里写进了 `via 10.168.2.3`，`ip route get 10.244.2.3` 看起来也完全正常，可因为 `Node 1` 跨着三层拿不到对端的 ARP 应答，数据包最终在邻居解析失败的状态里静默丢失；就算强行指给中间物理路由器，物理路由器也不认识 `10.244.x.x` 会照样扔掉。

为了兼顾性能与跨网能力，Flannel 在 VXLAN 后端里提供了一个折中开关 `DirectRouting: true`——同子网节点下发直连三层路由，跨子网节点自动回退 VXLAN 隧道。但是在这个混合开关上也埋着两个很容易被忽略的线上运维陷阱：其一，一旦某批节点物理子网掩码配混（比如部分机器是 `/24` 而另一些误配为 `/23`）或者机房交换机开了 Proxy ARP，会直接把 `DirectRouting` 的同子网判定带偏，制造出单向可达的流量黑洞；其二，在线上从 VXLAN 切到 `host-gw` 后如果仅仅修改 ConfigMap 重启 `flanneld`，旧内核里残留的 `flannel.1` 设备和历史路由并不会自动删干净，症状会表现成「配置改了却依然走不通或继续丢包」，必须显式清除旧接口与残余路由才能彻底生效。

## Calico 与 Cilium：从 BGP 动态路由到 eBPF 快速路径

看完 Flannel 之后，很多工程师在搭建数百乃至数千节点的生产集群时，很快就会意识到它的两块短板：一是完全不支持 `NetworkPolicy` 网络安全隔离策略，二是节点数上千之后 `flanneld` 依靠 API Watch 向全网每台主机铺静态路由表与 FDB 表的刷新风暴显得力不从心，且一旦节点异常宕机，静态写死的下一跳路由清理也相对滞后。

这时候，云原生网络世界里的另外两位重量级主角——Calico 与 Cilium——就带着截然不同的架构哲学登场了。

先看 Calico。相比于 Flannel 把宿主机当成「网桥加静态路由表」，由拥有深厚电信网络背景团队打造的 Calico 提出了一句极具穿透力的主张：**在容器网络里，彻底废除 `cni0` Linux 网桥，让每一台宿主机变成一台只靠三层路由和策略说话的纯粹 BGP 路由器。**

你可以直接在运行 Calico 的宿主机上敲下两条命令，亲眼看一看它跟 Flannel 究竟长得多不一样：

```bash
[root@node1 ~]# ip route show | grep -E "cali|bird"
10.244.1.4 dev cali3a9c1b02 scope link
10.244.1.5 dev cali8d7f2e11 scope link
10.244.2.0/26 via 10.168.0.3 dev eth0 proto bird

[root@node1 ~]# ip netns exec pod-a ip route show
default via 169.254.1.1 dev eth0
169.254.1.1 dev eth0 scope link
```

观察上面这两组输出，Calico 在单机和跨主机两个层面各做了一步极其精巧的设计：

在单机内部，Calico 放弃了所有容器共插一张 `cni0` 网桥的二层广播域，而是给每个 Pod 分配一对宿主机端命名为 `caliXXXX` 的 `veth`，并为每个本地 Pod 写下一条精确到 `/32` 的主机路由（`10.244.1.4 dev cali3a9c1b02`），同时利用 `169.254.1.1` 这个不占用真实业务规划地址的通用网关加上 `Proxy ARP`（不管 Pod 发 ARP 问谁，宿主机在 `cali` 口统一回自己的 MAC），让 Pod 无论请求同节点邻居还是跨节点对端，全部先走三层上送宿主机协议栈由路由表和策略链裁决，彻底消除了单机二层广播域内的 ARP 泛洪风险。

在跨节点层面，Calico 把 `calico-node` 拆成了三个分工明晰的常驻守护组件：`Felix` 负责监听策略与端点变化，维护本机 `/32` 路由并借助 `ipset` 与 `iptables-restore` 原子编译安全策略；`BIRD` 作为久经互联网骨干网考验的成熟 BGP 协议客户端，通过 TCP `179` 端口在集群节点间动态交换各自 `calico-ipam` 领到的 `/26` IP Block 块路由（即上面输出里的 `proto bird` 路由），一旦某台节点断电失联，BGP 保活定时器（Hold Timer，通常 90 秒量级）超时后全网邻居就会自动撤销它名下的全部路由而无需人工清理；而 `confd` 则负责监听配置变化并渲染 `bird.conf` 触发热加载。此外，当集群超过 50 台节点时，部署多副本的扇出代理 `Typha` 会挡在 API Server 前面，把几百上千个 `Felix` 的 Watch 长连接收口成少数几条，防止控制面把 etcd 拖垮。

不过，把 BGP 引入大规模集群同样会撞上一条经典协议边界，那就是 iBGP 的「水平分割」铁律。

在默认部署里，Calico 所有节点共享同一个私有自治系统号（AS `64512`），彼此组成 iBGP 对等体网络。为了防止路由环路，BGP 协议规定从某个 iBGP 邻居学到的路由绝对不能再转发给另一个 iBGP 邻居——这就迫使全集群每台节点都必须与其他所有节点两两建立 Full Mesh 全互联会话。算一下账你就知道有多恐怖：一个 `N` 节点的集群需要建立 `N * (N - 1) / 2` 条 TCP `179` 会话；`50` 台节点是 `1,225` 条会话勉强可控，一旦扩到 `200` 台节点会话数瞬间飙升至 `19,900` 条，`BIRD` 的连接维护和路由撤销收敛风暴会直接压垮控制面。

为了把会话复杂度从 `O(N^2)` 压回 `O(N)`，百节点以上集群必须关闭全互联，转而引入 RFC 4456 标准的 Route Reflector（RR，路由反射器）：挑选 `2` 至 `3` 台独立或低负载节点担任高可用反射器，赋予它们打破水平分割的合法权限，其余所有工作节点只和这几台 RR 建立星型连接（由于 BGP 通告携带的 `NEXT_HOP` 属性依然保持原始节点 IP，数据面流量照样两节点直连而绝不绕行 RR）；而在自建裸金属机房里，更符合 RFC 7938 数据中心实践的做法是直接让宿主机跑 eBGP 对接机架顶端的物理 ToR 交换机，把 Pod `/26` 块路由直接写进物理 Fabric。

至于跨可用区或跨三层子网的环境，由于公有云 VPC 虚拟路由器不愿和租户建 BGP 对等体且开启了源/目的地址校验，Calico 提供了正交的按需封包开关——你可以把 `IPPool` 设为 `ipipMode: CrossSubnet`（外层只加 `20` 字节 IP 头走 `tunl0`，但要注意云安全组必须放行 IP 协议号 `4` 且跨 NAT 路由器极易中断）或者 `vxlanMode: CrossSubnet`（外层走 `50` 字节 UDP `4789` 穿透力强，且 FDB 与 ARP 表同样由 `Felix` 确定性写下），实现「同机房纯三层直连、跨子网自动套隧道」的混合均衡。

下面这张图把 Calico 从小规模 Full Mesh 到大规模 Route Reflector 拓扑，以及跨子网 `CrossSubnet` 隧道切换的判断分支画在了一起：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph MESH["小集群默认: iBGP Full Mesh O(N^2)"]
        direction LR
        M1["Node 1"] <-->|"TCP 179"| M2["Node 2"]
        M2 <-->|"TCP 179"| M3["Node 3"]
        M1 <-->|"TCP 179"| M3
    end

    subgraph RR["百节点以上: Route Reflector O(N)"]
        direction TB
        RR1["RR 1 (高可用反射器)"]
        RR2["RR 2 (高可用反射器)"]
        R1["Node 1"] <--> RR1
        R1 <--> RR2
        R2["Node 2"] <--> RR1
        R2 <--> RR2
    end

    RR --> CROSS{"目标节点是否同物理子网?"}
    CROSS -->|"同子网 (CrossSubnet)"| DIRECT["纯三层直连 (0 封包开销)<br/>via 10.168.0.3 dev eth0 proto bird"]
    CROSS -->|"跨可用区 / 跨三层路由"| TUN["按需进 tunl0 (IPIP +20B)<br/>或 vxlan.calico (VXLAN +50B)"]

    classDef bgp fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef rr fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef tun fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class M1,M2,M3,R1,R2 bgp
    class RR1,RR2 rr
    class CROSS,DIRECT ok
    class TUN tun
```

图 3 Calico BGP Full-Mesh、Route Reflector 拓扑收敛与 CrossSubnet 按需封包路由分流

在真实运维 Calico 集群时，千万别把 `kubectl` 看到的正常状态直接等同于数据面通畅，排查跨机连通与地址池碎片往往需要直接请出 `calicoctl`：

```bash
[root@node1 ~]# calicoctl node status
IPv4 BGP status
+--------------+-------------------+-------+----------+-------------+
| PEER ADDRESS |     PEER TYPE     | STATE |  SINCE   |    INFO     |
+--------------+-------------------+-------+----------+-------------+
| 10.168.0.10  | node specific     | up    | 08:12:44 | Established |
+--------------+-------------------+-------+----------+-------------+

[root@node1 ~]# calicoctl ipam show --show-blocks
+----------+--------------------+-----------+------------+--------------+
| GROUPING |        CIDR        | IPS TOTAL | IPS IN USE |   IPS FREE   |
+----------+--------------------+-----------+------------+--------------+
| IP Pool  | 10.244.0.0/16      |     65536 | 192 (0%)   | 65344 (100%) |
| Block    | 10.244.1.0/26      |        64 | 18 (28%)   | 46 (72%)     |
+----------+--------------------+-----------+------------+--------------+
```

盯着上面 `calicoctl` 的两组输出：在 `node status` 里只要看到邻居状态不是 `Established` 而是反复在 `Active` 和 `Connect` 之间打转，说明问题出在 BGP 控制面（多半是防火墙拦了 TCP `179` 或 RR 集群 ID 配置错漏）；而在 `ipam show` 里，如果某个节点的 `/26` 块已经用光触发借调并产生大量零散 `/32` 路由，或者整池划得太碎导致「看似还有空余 IP 却再也切不出整块」，这里一眼就能抓出真凶。

然而，哪怕 BGP 已经把路由分发做到了极致，Calico 默认的传统模式和 Flannel 依然共享着同一个陈旧的内核瓶颈：**基于 `iptables` 链表和 `netfilter` 钩子的线性匹配与整表锁争用。**

要彻底绕开这道持续二十年的历史包袱，就轮到基于 eBPF（extended Berkeley Packet Filter）的 Cilium 出场了。

你可以把 eBPF 想象成一台运行在 Linux 内核空间里、受静态安全验证器（Verifier）严格监管的高性能即时编译（JIT）虚拟机：在程序挂载进内核之前，Verifier 会逐条指令做符号执行，证明它没有死循环、没有越界内存访问且只调用白名单内的内核 Helper 函数；一旦加载成功，Cilium 就可以直接把数据面逻辑编写成极小的内核程序，彻底绕过冗长的传统内核协议栈。

下面这张图把数据包穿过传统 `netfilter/iptables` 路径与穿过 Cilium `XDP`/`TC` eBPF 快速路径的位置差异清晰地对照在了一起。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    NIC["物理网卡 NIC / veth 对端收包"] --> XDP["1. XDP 驱动层钩子<br/>（sk_buff 分配之前，早丢弃与 DSR 改写）"]
    XDP --> SKB["分配内核 sk_buff 结构体"]
    SKB --> TCI["2. TC Ingress 钩子（clsact）"]

    TCI -->|"Cilium eBPF 快速路径<br/>直接查 BPF Map 哈希表 O(1)"| EBPF["查 ipcache / policy / ct4_global<br/>通过 bpf_redirect 直投目标网卡"]
    TCI -->|"传统网络路径"| NF["3. Netfilter PREROUTING / FORWARD<br/>逐条遍历 iptables 规则链 O(N)"]
    NF --> ROUTE["宿主机 IP 路由查找"]
    ROUTE --> TCE["4. TC Egress 钩子"]
    EBPF --> POD["目标 Pod eth0（零 netfilter 介入）"]
    TCE --> POD

    classDef fast fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef hook fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef slow fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class XDP,TCI,TCE hook
    class EBPF,POD fast
    class NF,ROUTE,SKB slow
```

图 4 Cilium 借助 XDP 与 TC 钩子绕开传统 Netfilter 线性规则链的快速路径对比

从上图中不难看出 Cilium 速度奇快且扩展性惊人的两大底层秘密：

第一，它把挂载点卡在了 `netfilter` 之前，甚至连宿主机上层协议栈一并旁路。在网卡驱动刚收包、连 `sk_buff` 内存结构都还没分配的 XDP（eXpress Data Path）层，Cilium 就能以极低开销执行主机防御丢弃与 NodePort 转发；而在 `sk_buff` 刚成形的 TC（Traffic Control）`clsact` ingress/egress 钩子上，挂载在每根宿主机 `lxc*` 虚拟网线与物理网卡上的 `bpf_lxc` 程序会直接接管数据包，完成策略判定与地址改写；如果内核版本达到 Linux `5.10+` 并开启了 eBPF Host-Routing 模式，数据包从 `lxcA` 的 TC ingress 进入宿主机后，直接调用 `bpf_redirect_peer()` 把报文塞进同节点对端 `Pod` 的网络命名空间队列，或者调用 `bpf_redirect_neigh()` 直接查询邻居二层头并重定向到物理网卡 `eth0` 的发送队列——整个包压根不再走一遍宿主机传统的 `netif_receive_skb` → `ip_rcv` → 五道 `netfilter` 钩子 → `ip_forward` 协议栈，单跳延迟与 CPU 占用直接压低了一个台阶。当然，由于单段 eBPF 程序受 Verifier 指令数与栈深度上限约束，Cilium 利用 `bpf_tail_call` 尾调用（上限 32 层）把复杂逻辑切分成多个小程序串联接力；而在 `connect()` 阶段直接替代 `kube-proxy` 的 Socket 层机制，我们会在下一篇文章里详细拆解。

第二，它用内核态哈希表与 Security Identity（安全身份）彻底重构了状态查找与策略规模模型。具体到数据包经过的路径上，核心由几张职责分明的 BPF Map 协同驱动：`cilium_lxc` 记录本机所有端点 `Pod` 的网卡索引与 MAC 地址，`cilium_ipcache` 把集群内外部 CIDR 网段映射成目标节点的 VTEP IP 与 32 位整数身份，`cilium_policy` 存放按「身份对 + 端口协议」编排的允许规则，而 LRU 结构的 `cilium_ct4_global` 则负责高并发连接跟踪状态缓存。在 Cilium 里，不再需要把几千个 Pod IP 塞进 `iptables` 链或 `ipset` 里，而是根据 Pod 标签集哈希算出集群唯一的 32 位整数身份（例如所有 `app=frontend` 共用同一个身份数字），跨节点通信时把源身份直接编码进 VXLAN/Geneve 隧道头（或直连路由下靠接收端查 `cilium_ipcache` 反推），接收端 TC 程序只需查一次 `cilium_policy` 哈希表即可完成 `O(1)` 策略裁决——哪怕 Pod 成千上万次崩溃重建更换 IP，只要标签没变策略规则就纹丝不动。

更令人省心的是可观测性的副产品：由于数据面程序本来就握着流身份和策略裁决结果，Cilium 让内核顺手把每条被放行或拦截的元数据写进 `cilium_events` Ring Buffer，运维人员不需要全盘 `tcpdump`，只需执行下面这条命令就能拿到带着 Pod 身份、HTTP 路径和拒绝原因的实时流证据：

```bash
$ hubble observe --verdict DROPPED --namespace order
Feb 14 10:23:41.102: order/frontend-7c9d:49210 (ID:1042) -> order/db-0:5432 (ID:2089) policy-verdict:none EGRESS DROPPED (TCP Flags: SYN)
```

上面这行输出一针见血地指明了「谁在什么身份下被拒绝、死在哪一侧方向」，把以往只能靠人肉核对规则链的排障变成了结构化流查询（这里顺带提一句，Calico 后来也同样引入了基于 TC/XDP 的可选 eBPF 数据面以摆脱 `iptables` 瓶颈）。

> [!warning] 注意：Cilium Security Identity 的标签基数陷阱与内核门槛
> 由于 Identity 是由标签组合算出来的，如果集群管理员不小心把带随机后缀的临时标签（比如 Deployment 自动生成的 `pod-template-hash`）或版本号卷入策略依赖，每次滚动发布都会逼出成批全新 Identity 触发 `cilium_policy` 重整和大量 Endpoint 重新编译，表现成发布期间新 Pod 启动突然变慢。此外，L7 HTTP/gRPC 策略解析超出了 eBPF Verifier 限制，依然需要把流量透明重定向到每节点共享的 Envoy 代理；更硬的一条底线是，诸如 `Socket-Level LB`、`Ring Buffer` 与 BTF/CO-RE 可移植能力普遍要求节点运行 Linux `5.4` 至 `5.10 LTS` 及以上内核，老旧内核资产池切勿盲目打开全特性。

为了方便你在架构评审时快速理清三代主流方案的技术代际与适用边界，我把 Flannel、Calico 与 Cilium 的核心维度整理在了下面这张对照表里：

| 对比维度 | Flannel（VXLAN / host-gw） | Calico（BGP / 按需隧道） | Cilium（eBPF 快速路径） |
| :--- | :--- | :--- | :--- |
| 数据面核心载体 | `cni0` 网桥 + `flannel.1` VTEP / 静态路由 | 无网桥 `cali*` `/32` 路由 + `iptables`/可选 eBPF | XDP / TC / Socket eBPF 程序 + BPF Map |
| 路由同步机制 | `flanneld` Watch 节点全量下发静态条目 | `BIRD` BGP 动态协议（百节点以上需 RR） | `cilium-agent` 增量更新 Map（可选 BGP/隧道） |
| NetworkPolicy 能力 | 原生不支持（需外挂组件补齐） | 成熟 L3/L4（`ipset` + `iptables`）及全局策略 | 基于标签 Identity 的 O(1) L3/L4 及 Envoy L7 |
| 内核版本要求 | 极低（Linux 3.10+ 即可稳定运行） | 中等（常规 BGP 兼容老内核，eBPF 模式需 5.10+） | 较高（推荐 Linux 5.10 LTS 及以上支持全特性） |
| 典型运维复杂点 | 路由表与 FDB 静态状态易失步、缺观测 | 需掌握 BGP 状态、RR 拓扑与 `ipset` 排障 | 团队需掌握 `cilium` / `bpftool` / Hubble 工具链 |

## Overlay 封装的隐性税单：MTU 减法与「小包通、大包断」定位

讲透了三大插件的原理与选型之后，我必须把跨主机容器网络在生产环境里排名第一的「灵异故障」单独拉出来讲清楚，那就是由 Overlay 封装引发的 MTU 减法陷阱与「小包通、大包断」故障现象。

很多团队在线上都遇到过一模一样、让人百思不得其解的报错现象：同一条跨节点访问路径上，你在 `Pod A` 里去 `ping` `Pod B` 延迟只有零点几毫秒、百分之百通畅，用 `curl` 拉一个几十字节的 `/healthz` 接口也秒回 `200 OK`；可一旦业务开始走真实流量，无论是上传一张几百 KB 的图片、做一次带有长证书链的 TLS 握手，还是跑起大体积 RPC 批处理，请求都会在发出后瞬间卡死，最终以 `connection reset` 或超时收场。

造成这种诡异分裂的罪魁祸首，其实就藏在一笔小学水平的字节减法账里。

标准的物理以太网路径默认最大传输单元 MTU（Maximum Transmission Unit）通常是 `1500` 字节，这 `1500` 字节是包含内层 IP 头与 TCP/UDP 负载在内的硬上限；一旦采用 Overlay 隧道封装，外层必须从这同一份 `1500` 字节预算里硬生生抠出一块来放外层协议头：

| 网络路径 / 封装模式 | 外层追加固定头部构成 | 物理 MTU 1500 时的安全 Pod MTU | 机房开启巨型帧 9000 时的安全 Pod MTU |
| :--- | :--- | :--- | :--- |
| 纯三层路由（`host-gw` / Calico BGP / 云 ENI） | `0` 字节（无外层封装） | `1500` 字节 | `9000` 字节 |
| Calico IPIP 隧道（`tunl0`） | `20` 字节（外层 IPv4 头） | `1480` 字节 | `8980` 字节 |
| Flannel / Calico / Cilium VXLAN | `50` 字节（外 IP 20 + UDP 8 + VXLAN 8 + 内以太 14） | `1450` 字节 | `8950` 字节 |
| Cilium Geneve 隧道（带基础选项） | `58+` 字节（含可变 Geneve Option 头部） | `1442` 字节左右（视 Option 长度定） | `8942` 字节左右 |

读懂了上面这笔减法账，如果一切配置严格对齐，原本是不应该出故障的：在标准的 VXLAN 集群里，CNI 会把宿主机隧道口 `flannel.1` 和所有 Pod 内部 `eth0` 的 MTU 一并降成 `1450`，Pod 内核协议栈在发起 TCP 三次握手时，会自动把发送给对端的 MSS（Maximum Segment Size，最大分段大小）按 `1450 - 20(IP) - 20(TCP) = 1410` 字节通告出去；这样哪怕应用塞过来 `10 MB` 数据，TCP 也会老老实实把它切成每片不超过 `1450` 字节的 IP 包，加上 `50` 字节 VXLAN 外壳正好 `1500` 字节贴着物理上限飞过去。

问题偏偏就出在现实生产网络里的「MTU 不对称」与「PMTUD 静默丢弃」两件事撞在了一起。

假设你在集群里把底层从 `host-gw` 切换成了 VXLAN，或者某个公有云底层 VPC 自己就已经跑了一层外层隧道导致可用网络上限只剩 `1400` 字节（如果在这种「Overlay 叠 Overlay」之上再开启 `60` 字节左右开销的 WireGuard 节点加密，可用净荷还要再被切掉一截），甚至某台新加节点上的网桥忘了刷新配置，导致 `Pod A` 内部的 `eth0` 依然顶着 `1500` 的旧 MTU 在干活。

此时，灾难性的连锁反应就会沿着下面这张图一步步发生：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["Pod A 发送 1472B 载荷 + 28B 头 = 1500B 报文<br/>（Pod eth0 MTU 被误留为 1500，且 IP 置 DF 不分片位）"] --> VTEP["Node 1 flannel.1 强行加上 50B VXLAN 头<br/>整包膨胀至 1550B"]
    VTEP --> SW{"物理交换机或公有云 VPC<br/>（实际网络上限 1500B 或 1400B）"}
    SW -->|"报文超限且带 DF=1"| DROP["直接丢包并回发 ICMP Type 3 Code 4<br/>（Fragmentation Needed）"]
    DROP --> FW{"云安全组 / 宿主机防火墙<br/>是否放行 ICMP 差错报文?"}
    FW -->|"通常被默认拦截丢弃"| BLACK["PMTUD 失效：Pod A 永远不知道该调小发包尺寸<br/>小包全通，大包持续重传直至超时"]
    FW -->|"放行且正确送达"| OK["内核缩小路径 MTU 缓存并重传"]

    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class APP,VTEP,SW,DROP,BLACK err
    class FW gate
    class OK ok
```

图 5 Overlay 超限报文遇到安全组拦截 ICMP 导致 PMTUD 失效与大包黑洞过程

从上图中不难看出为什么 `ping` 通而文件传输必断：默认 `ping` 包加上 IP/ICMP 头总共才 `84` 字节，加上 `50` 字节隧道头也远低于 `1500`，自然一路畅通；而大包在超出物理路径上限时由于现代操作系统默认开启了 `DF`（Don't Fragment，禁止分片）标志位，物理路由器或宿主机只好把包丢掉，并按规范回发一个 `ICMP Type 3 Code 4`（Fragmentation Needed）报文通知源端缩小尺寸——偏偏大多数云上安全组和企业防火墙为了防扫描直接把这类 ICMP 差错报文一刀切死，导致路径 MTU 发现机制（PMTUD）彻底失明，发送端只能傻傻地按 `1500` 字节反复重传同一个大包直到彻底断开。更雪上加霜的是，万一路径中某台路由器被迫做了 IP 分片，只有第一个分片带 TCP/UDP 端口号，后续分片没有端口信息会导致沿途节点 NAT 或 `conntrack` 无法匹配条目直接丢包，让重组彻底失败。

在真实生产环境里遇到这类疑似 MTU 故障时，千万不要盲目重启节点或胡乱改应用超时，只需按顺序敲下三组命令就能在两分钟内锁定实锤证据：

```bash
# 第一步：三点对账，确认物理网卡、隧道口与 Pod 内 eth0 的 MTU 是否形成严格递减链
[root@node1 ~]# ip -o link show eth0 flannel.1 | awk '{print $2, $4, $5}'
eth0: mtu 1500
flannel.1: mtu 1450

$ kubectl exec -it pod-a -- ip -o link show eth0
3: eth0@if14: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP

# 第二步：带上 DF 标志（-M do）做二分载荷长度探测（载荷 + 28B IP/ICMP头 = 真实包长）
$ kubectl exec -it pod-a -- ping -M do -s 1472 -c 2 10.244.2.3
ping: sendmsg: Message too long      # 若本地 eth0 为 1450 则直接报本地超限；若放行出去则卡死超时

$ kubectl exec -it pod-a -- ping -M do -s 1422 -c 2 10.244.2.3
64 bytes from 10.244.2.3: icmp_seq=1 ttl=62 time=0.412 ms

# 第三步：追踪路径真实 MTU（检查中间哪一跳收窄了阈值）
$ kubectl exec -it pod-a -- tracepath -n 10.244.2.3
 1?: [LOCALHOST]                      pmtu 1450
 1:  10.244.1.1                        0.089ms
 2:  10.244.2.3                        0.415ms reached
     Resume: pmtu 1450 hops 2 back 2
```

看清上面这三段输出里藏着的诊断逻辑：第一段命令一眼揭穿了 `flannel.1` 已经是 `1450` 而 `pod-a` 的 `eth0` 却漏成了 `1500` 的配置撕裂；紧接着在第二段里用 `-M do` 锁死不分片，`1472` 字节负载（对应 `1500` 字节 IP 包）失败而下调到 `1422` 字节负载（对应 `1450` 字节 IP 包）立刻秒通，直接把隐蔽的黑洞区间钉死在了 `1450` 边界上；最后 `tracepath` 可以直观把沿途每一跳反馈的 `pmtu` 打印出来（若中间专线只有 `1380` 而安全组又放行了 ICMP，这里就会直接亮出 `1380`）。还要特别提醒一句：抓包时如果网卡开启了 GSO/GRO 硬件卸载，`tcpdump` 看起来可能出现超过 `1500` 字节的假巨帧，那只是内核还没交给网卡切分的软件合并包，因此判断 MTU 问题切忌只看 `tcpdump` 包长而跳过 `ping -M do` 实测。

> [!note] 备注：TCPMSS 钳制不是解决 MTU 错配的万能药
> 很多运维同学喜欢在宿主机出口直接补一条 `iptables -t mangle -A POSTROUTING -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu` 来强行缩小 TCP 握手时的 MSS 通告尺寸，这确实能迅速救活绝大多数 HTTP 或数据库 TCP 连接。但是请务必记住，这条规则只认 TCP `SYN` 报文，对 UDP、ICMP 以及正在快速普及的 QUIC/HTTP3 协议完全不起作用；一旦遇到 DNS 大响应包或 UDP 游戏/音视频报文超长，照样会在隧道口丢进黑洞，因此治本之策永远是在 CNI 配置与 `containerd` 模板里把最窄物理/叠加通道的 `MTU` 显式向下对齐（例如云上再跑 VXLAN 就直接设成 `1400` 甚至 `1380`），并在自建机房条件允许时全网开启 `9000` 字节巨型帧。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 跨主机网络模型的核心设计原则，以及从 Flannel、Calico 到 Cilium 这三代主流 CNI 插件是如何把隔离的容器接入全集群扁平网络的。

回顾整条技术演进主线，Kubernetes 先用「IP-per-Pod、Pod 间无 NAT 直连、Node 与 Pod 无 NAT 互通」这三条基本假设划定了不可退让的架构底线，并靠极简无状态的 CNI 管道契约与可插拔的 IPAM 子系统把复杂多变的物理实现成功解耦到了外部生态；随后我们在两台真实宿主机的控制表和包头里走完了 Flannel VXLAN 靠路由表、静态 ARP 与 FDB 协同封包，以及 `host-gw` 舍弃封包走纯三层路由的逐跳路径；紧接着我们看到了 Calico 如何彻底抛弃单机网桥、靠 BGP 与 Route Reflector 在大规模集群里做路由动态收敛与策略隔离，以及 Cilium 如何借力内核 eBPF 虚拟机在 XDP 与 TC 钩子上把链表匹配升维成常数级 Map 查表与基于标签的 `Security Identity`；最后又通过一笔 `50` 字节减法账拆穿了「小包通、大包断」的根因定位方法。

归根结底，没有任何一种 CNI 插件能够脱离团队运维能力与底层物理条件独立成为银弹——Overlay 用几十字节的封装头换来了跨云跨子网的绝对可移植性，Underlay 路由用对物理网络的更高要求换来了原生线速与全路径清晰拓扑，而 eBPF 则用更高的内核版本门槛换来了高性能与精细观测。在下一篇文章中，当全集群的 Pod 已经可以通过真实 IP 跨主机自由通信之后，我们将把视角上移一层，剖析面对 Pod 生灭带来的 IP 漂移问题时，[[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|Service、EndpointSlice 与 kube-proxy]] 是如何打造出那层稳定虚拟入口的。

## 参考资料

1. Kubernetes Official Documentation, *Cluster Networking & The Kubernetes Network Model*: https://kubernetes.io/docs/concepts/cluster-administration/networking/
2. Container Network Interface (CNI) Specification v1.0.0 (`SPEC.md` & `CONVENTIONS.md`): https://github.com/containernetworking/cni/blob/main/SPEC.md
3. Flannel Project Documentation, *Flannel Backends (VXLAN, host-gw, DirectRouting)*: https://github.com/flannel-io/flannel/blob/master/Documentation/backends.md
4. Project Calico Documentation, *Configuring BGP & Route Reflectors / IP Pools*: https://docs.tigera.io/calico/latest/networking/configuring/bgp
5. IETF RFC 7348 (*VXLAN*) & RFC 4456 (*BGP Route Reflection*): https://datatracker.ietf.org/doc/html/rfc7348
6. Cilium Official Documentation, *eBPF Datapath, Security Identities & Hubble*: https://docs.cilium.io/en/stable/network/concepts/routing/
