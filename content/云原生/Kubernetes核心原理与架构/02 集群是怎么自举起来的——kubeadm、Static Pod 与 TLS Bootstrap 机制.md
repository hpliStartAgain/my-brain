---
title: "02 集群是怎么自举起来的——kubeadm、Static Pod 与 TLS Bootstrap 机制"
date: 2026-12-16
tags: [Kubernetes, 云原生, 高可用, 安全, 运维]
keywords: [kubeadm, Static Pod, Mirror Pod, TLS Bootstrap, Bootstrap Token, MountPropagation, cluster-info, PKI, Stacked etcd, v1beta4]
aliases: [集群是怎么自举起来的, kubeadm工作原理解析, Static Pod与TLS Bootstrap]
---

# 02 集群是怎么自举起来的——kubeadm、Static Pod 与 TLS Bootstrap 机制

**摘要：**

上一篇文章拆解了控制平面与数据平面如何围绕 API 对象异步协作，但把这套图景拨回零号时刻，一个「先有鸡还是先有蛋」的工程悖论立刻浮现：在现代集群里，`kube-apiserver`、`etcd`、`kube-scheduler` 和 `kube-controller-manager` 全都是以 Pod 形式跑在容器里的，可集群还没建立时根本没有调度器和接口网关，整座集群究竟靠什么自己拉起自己？本文沿着「`kubelet` 宿主机折中 → `kubeadm init` 分阶段自举 → Static Pod 与 Mirror Pod 解锁循环 → `kubeadm join` 双重防线与 TLS Bootstrap → 控制面高可用与升级生产边界」这条因果链，为你彻底讲透 Kubernetes v1.35 至 v1.37 时代 `kubeadm` 的底层自举原理。文章先从 Linux Mount Namespace 的 `MountPropagation` 内核传播表机制出发，用真实挂载隔离实验说明为何不能简单把 `kubelet` 塞进普通容器；随后对照 `kubeadm.k8s.io/v1beta4` 配置逐阶段剖析 Preflight 检查、三座隔离 CA 证书树、`admin.conf` 与 `super-admin.conf` 权限分化、Static Pod 本地拉起及 Mirror Pod 只读投影；接着还原工作节点如何依托 `cluster-info` 的 HMAC-SHA256 JWS 签名与 SPKI 公钥固定防住中间人攻击，再凭借权限极窄的 Bootstrap Token 与 CSR 自动审批控制器在私钥不离节点的前提下签发 mTLS 证书并完成自动轮换；最后对比 Stacked etcd 与 External etcd 的故障域及磁盘 I/O 隔离边界，剖析多主节点有序加入、滚动升级序列以及 `kubeadm` 在生产环境中的真实定位。

## 先有鸡还是先有蛋：为什么不能用普通容器运行 kubelet

今天我和你分享的主题是：Kubernetes 集群在零号时刻是如何自举起来的，以及隐藏在 `kubeadm`、Static Pod 与 TLS Bootstrap 背后的底层机制。

在上一篇文章 [[云原生/Kubernetes核心原理与架构/01 从 Borg 到 Kubernetes——为什么容器编排的本质是云原生操作系统|01 从 Borg 到 Kubernetes]] 中，我为你梳理了控制平面与数据平面之间清晰的轮毂-辐条分工：`kube-apiserver` 作为唯一入口读写 `etcd`，`kube-scheduler` 和 `kube-controller-manager` 监听变更并输出期望状态，每个节点上的 `kubelet` 则把分派到本机的 Pod 翻译成真实运行的容器进程。

不过，只要你稍微往深处多想一步，就会在整套架构的起点处撞上一道极具挑战性的循环依赖难题。

在现代 Kubernetes 集群里，哪怕是控制平面自己那几个核心组件——`kube-apiserver`、`kube-controller-manager`、`kube-scheduler` 以及本地 `etcd`——本身也全都是被打包成容器镜像、以 Pod 的形态运行在控制节点上的。

这就引出了一个绕不过去的工程悖论：如果集群还没有建起来，API Server 尚未启动、调度器尚未就位、节点还没有向控制面注册任何证书和身份，到底是谁把第一个 `kube-apiserver` 和 `etcd` 容器拉起来的，而新加入的工作节点又如何在没有任何凭证的前提下安全拿到第一张身份证书呢？

在 Kubernetes 诞生的早期阶段，社区并没有给出标准化的答案，工程师往往只能依靠几百行脆弱的 Shell 安装脚本，或者引入学习成本甚至高于 Kubernetes 本身的 Ansible、SaltStack 等专业运维工具，把几十个编译好的二进制文件、TLS 证书、环境变量和 `systemd` 单元文件逐台推送到服务器上。

而且，那种「手工拼装二进制」的方式极其容易因为参数遗漏或证书 SAN（Subject Alternative Name）配置偏差导致集群半途卡死，只要换一台新发行版的 Linux，脚本里的路径假设和依赖检查就可能当场失效。

直到社区推出了原生自举工具 `kubeadm`，整套初始化流程才被收拢进两条清晰且幂等的声明式入口命令里：`kubeadm init` 负责在第一台机器上从零拉起控制平面，`kubeadm join` 负责把更多控制面节点和工作节点安全地接入集群。

看到这里，刚理解完 [[云原生/容器运行时与镜像原理/04 现代容器运行时链路——CRI、containerd、shim v2 与 runc 进程模型|04 现代容器运行时链路]] 的你脑海里很可能会跳出一个非常自然的念头：既然 `kube-apiserver`、`etcd` 这些组件都能打包成标准 OCI 镜像用容器跑起来，那我们干脆把 `kubelet` 自己也放进一个普通 `containerd` 容器里运行，整台宿主机上只要装一个 `containerd` 不就彻底实现「全容器化交付」了吗？

事实上，早年 Kubernetes 官方仓库里的部署脚本确实沿着这条路试过，甚至今天在诸如 `kind`（Kubernetes in Docker）这类本地开发测试工具里依然能看到嵌套容器的影子，但在标准的裸金属或云主机生产集群里，把 `kubelet` 直接塞进普通容器运行，会立刻撞上一堵来自 Linux 内核隔离机制的硬墙——Mount Namespace 的挂载传播死结。

要看清这堵墙到底是怎么卡死 `kubelet` 的，我们必须先还原一个日常生产场景下 `kubelet` 的真实工作内容。

`kubelet` 固然可以通过挂载宿主机的 `/run/containerd/containerd.sock` 套接字去调用 CRI 接口创建和启停容器，但它干的活远不止发 gRPC 请求这么简单。每当一个挂载了 NFS、iSCSI 或是云盘 CSI（Container Storage Interface）持久化卷的 Pod 调度到本机时，`kubelet` 必须先在宿主机指定的卷路径 `/var/lib/kubelet/pods/<pod-uid>/volumes/` 下把远端块设备或网络文件系统真实地 `mount` 挂载到位，再通知 `containerd` 和 `runc` 把这段目录绑定挂载进业务容器的根目录里。

现在问题来了：Linux 内核在通过 `clone(CLONE_NEWNS)` 创建容器时，会为容器分配一个独立的 Mount Namespace，而且容器运行时出于安全隔离考量，默认会把容器内根文件系统的挂载传播属性（Mount Propagation）设为 `private`。

我们可以直接在任何一台现代 Linux 宿主机上用三条命令把这层隔离现象亲手复现出来，顺带看一眼内核挂载信息里的传播组标记，你就明白为什么挂载动作会「穿不出去」。

```bash
$ mkdir -p /tmp/host-vol /tmp/src-data
$ echo "secret-payload" > /tmp/src-data/hello.txt
$ findmnt -no TARGET,PROPAGATION /
/ shared
$ sudo unshare --mount --propagation private /bin/bash -c \
  'mount --bind /tmp/src-data /tmp/host-vol && findmnt -no TARGET,PROPAGATION /tmp/host-vol'
/tmp/host-vol private
$ ls -la /tmp/host-vol
total 0
```

把目光停在上面最后一行输出上：明明子进程已经在 `unshare --mount --propagation private` 模拟的容器挂载命名空间里成功执行了 `mount --bind`，甚至子进程内部 `findmnt` 也清晰看到了 `/tmp/host-vol` 挂载条目，可一旦切回宿主机视角执行 `ls -la /tmp/host-vol`，目录里依然空无一物。

为什么会这样呢？我们可以钻进 Linux 内核 VFS（虚拟文件系统）的挂载传播模型里看清它的底层逻辑。在 Linux 内核里，每一个挂载点在 `/proc/<pid>/mountinfo` 中都带有传播关系标记，核心分为三档：`shared`（对应 Kubernetes 里的 `Bidirectional`，同属一个 Peer Group 的挂载点之间双向同步挂载与卸载事件）、`slave`（对应 `HostToContainer`，只单向接收来自宿主机主 Peer Group 的挂载事件，内部挂载不外传）以及默认的 `private`（对应 `None`，完全切断双向事件传播）。

容器化 `kubelet` 之所以走不通，根源不在于打包形式，而在于宿主机与容器之间无法靠常规开关绕过的内核挂载传播与资源树控制边界。

因为普通容器里的 `kubelet` 运行在 `private` 模式的 Mount Namespace 中，它在自己容器视图里执行的 `mount -t nfs` 或 CSI `NodePublishVolume` 绑定挂载，全都被锁死在它自己的命名空间里，根本无法反向传播回宿主机的根 Mount Namespace；而随后由宿主机上的 `containerd` 与 `runc` 拉起业务 Pod 容器时，运行时读到的恰恰是宿主机视角的 `/var/lib/kubelet/pods/...` 目录，结果业务容器挂载进去的是一片空目录，所有持久化数据与挂载点全部失效。

你可以直接在宿主机上翻开 `/proc/self/mountinfo` 与隔离进程里的 `/proc/<pid>/mountinfo` 对照一下末尾的可选字段：宿主机挂载项尾部会明确印出 `shared:1` 这样的对等传播组编号，一旦挂载发生，同一编号组里的所有挂载视图都会收到内核 VFS 通知；而隔离容器里的挂载项尾部空空如也或者带有不回传的从属编号，容器内部再怎么 `mount`，宿主机上的目录树都不会泛起半点涟漪。

下面这张结构图把「容器化 `kubelet` 的挂载断链」与「宿主机原生 `kubelet` 的正常传递链」放在一起做了对比，你可以顺着挂载点的流向一眼看穿其中的症结。

这里顺便回答一个经常让进阶工程师困惑的反问：既然宿主机挂载传播这么麻烦，为什么像 Ceph CSI 或 EBS CSI 这样的存储插件的 Node DaemonSet 偏偏就能以普通 Pod 容器的形式跑在集群里呢？答案恰恰在于顺序与特权前提——CSI Node 插件容器确实靠声明 `privileged: true` 加上 `mountPropagation: Bidirectional` 把挂载事件传回宿主机，但这一招之所以能奏效，全靠早一步运行在宿主机上的原生 `kubelet` 已经把宿主机 `/var/lib/kubelet` 根目录提前标记成了 `shared` 挂载点、并且把插件套接字稳稳挂在了宿主机命名空间里；如果连 `kubelet` 自己也退回到容器内部，就没有谁来替所有节点级组件撑起这把宿主机根挂载伞了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph BAD["假设方案：kubelet 运行在普通容器内"]
        direction TB
        K_BOX["容器内 kubelet<br/>(独立 Mount Namespace: private)"] -->|"1. 执行 mount NFS / CSI"| M_PRIV["容器内可见 /var/lib/kubelet/pods/...<br/>(挂载事件无法回传宿主机)"]
        HOST_DIR1["宿主机 /var/lib/kubelet/pods/...<br/>(目录依然为空)"] -.->|"2. bind mount 空目录"| APP1["业务容器 rootfs<br/>挂载失效或数据写进本地层"]
    end

    subgraph GOOD["kubeadm 方案：kubelet 直接运行在宿主机"]
        direction TB
        K_HOST["宿主机 kubelet<br/>(systemd 原生托管)"] -->|"1. 直接操作宿主机 Mount NS"| HOST_DIR2["宿主机 /var/lib/kubelet/pods/...<br/>(真实挂载点就绪)"]
        HOST_DIR2 -->|"2. containerd + runc bind mount"| APP2["业务容器 rootfs<br/>正常读写持久卷"]
    end

    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef good fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class K_BOX,M_PRIV,APP1 bad
    class K_HOST,HOST_DIR2,APP2 good
    class HOST_DIR1 mid
```

图 1 容器化 kubelet 触发的 Mount Namespace 挂载传播断链与 kubeadm 宿主机部署方案对比

从上图中不难看出，仅仅为了隔着一层 Mount Namespace 让挂载生效，早年确实有人尝试给容器化的 `kubelet` 加上 `--privileged` 特权模式，并强制把 `/var/lib/kubelet` 设成 `mountPropagation: Bidirectional`（对应内核的 `rshared` 双向递归共享传播）再预先在宿主机执行 `mount --make-rshared /`。

不过，即便强行撬开这扇 `rshared` 后门，容器化 `kubelet` 依然会撞上另外三道很难绕开的工程麻烦：第一，如果宿主机根文件系统或父目录因为某些操作系统发行版或 `systemd` 默认策略未预先标记为 `shared`，运行时请求 `rshared` 传播时在某些内核组合下可能静默退化成 `private`，排查极其隐蔽；第二，在现代标配 Cgroups v2 与 `systemd` 驱动的节点上，`kubelet` 必须直接通过 `/run/systemd/private` 与宿主机 `systemd` 通信来创建和回收 `kubepods.slice` 资源树，同时还要操控主机内核模块、`udev` 与设备文件锁；第三，如果 `kubelet` 自己就是由 `containerd` 托管的一只普通容器，一旦你需要在线升级或重启 `containerd`，容器引擎的重启可能会连带中断或卡住容器化的 `kubelet`，重新制造出「谁来守护守护者」的循环依赖。

也正因为如此，**`kubeadm` 选择了一条务实的工程边界：将 `kubelet` 直接交由宿主机 `systemd` 托管，其余控制面组件全部装进容器运行。**

顺带一提，你可以检查一下安装了 `kubeadm` 软件包之后宿主机上的 `systemd` 单元扩展文件 `/usr/lib/systemd/system/kubelet.service.d/10-kubeadm.conf`，看看这套宿主机接管机制到底有多简洁：

```ini
[Service]
Environment="KUBELET_KUBECONFIG_ARGS=--bootstrap-kubeconfig=/etc/kubernetes/bootstrap-kubelet.conf --kubeconfig=/etc/kubernetes/kubelet.conf"
Environment="KUBELET_CONFIG_ARGS=--config=/var/lib/kubelet/config.yaml"
EnvironmentFile=-/var/lib/kubelet/kubeadm-flags.env
EnvironmentFile=-/etc/default/kubelet
ExecStart=
ExecStart=/usr/bin/kubelet $KUBELET_KUBECONFIG_ARGS $KUBELET_CONFIG_ARGS $KUBELET_KUBEADM_ARGS $KUBELET_EXTRA_ARGS
```

读懂上面这几行 `systemd` Drop-in 配置，你就能一眼看穿宿主机原生 `kubelet` 与 `kubeadm` 之间的协作接口：操作系统包管理器只负责把中立的 `kubelet` 静态配置和 `systemd` 服务拉起来，而真正绑定集群的动态参数（比如 `--container-runtime-endpoint=unix:///run/containerd/containerd.sock`）和 `/var/lib/kubelet/config.yaml` 全部交由 `kubeadm` 在初始化或加入节点时按需写入并热重启 `kubelet`。

在正式扣动 `kubeadm init` 的扳机前，现代 Kubernetes v1.35 至 v1.37 节点上还需要确认 Cgroups v2 统一层级与 `containerd` 2.x 运行时都已经处于就绪状态：

```bash
$ test -f /sys/fs/cgroup/cgroup.controllers && echo "cgroup-v2-enabled"
cgroup-v2-enabled
$ systemctl is-active containerd kubelet
active
active
```

这两条验证命令在现代版本里尤其关键：第一条检查 `/sys/fs/cgroup/cgroup.controllers` 是否存在，因为从 Kubernetes v1.35 起 `kubelet` 默认开启了 `failCgroupV1: true`，一旦检测到节点仍运行在 legacy Cgroups v1 上就会直接拒绝启动；第二条确认 `containerd` 守护进程已经正常监听 CRI 套接字（此时刚装好的 `kubelet` 虽由 `systemd` 托管，但在 `kubeadm` 写入配置文件之前会按预期处于等待配置的循环状态）。同时控制面 Static Pod 清单还会统一带上 `priorityClassName: system-node-critical`，由 `kubelet` 赋予控制面进程极低的 `-999` `oom_score_adj` 值，确保节点哪怕遭遇内存告警也绝不轻易被内核 OOM Killer 误杀。

关于 Cgroups v2 的统一层级树以及 `containerd` 2.x 如何通过 CRI 接口对接 `runc`，你可以随时回溯 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|02 资源约束与压力感知]] 进一步印证节点底座要求。

## kubeadm init 的自举流水线：Preflight、PKI 树与 Static Pod 破局

宿主机上的 `containerd` 和原生 `kubelet` 准备妥当后，真正破局的第一声发令枪就落在了第一台控制面节点上的 `kubeadm init` 命令。

在深入具体步骤之前，我们需要先纠偏一个过时的操作习惯：早年的教程往往习惯让你直接在命令行后面拼上十几个 `--apiserver-advertise-address`、`--pod-network-cidr`、`--image-repository` 参数来跑 `kubeadm init`，但在真实的生产集群里，这种散落在命令历史里的参数既无法被 Git 审计，也无法精细调整控制面组件的超时阈值、加密算法与 `kubelet` 运行基线。

在现代 Kubernetes v1.35 至 v1.37 版本中，官方标准做法是通过声明式的 `kubeadm.k8s.io/v1beta4` 配置文件（在 v1.31 引入并取代逐步弃用的 `v1beta3`）把所有自举参数固化成可复现的清单，就像下面这份最小生产配置模板一样：

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: InitConfiguration
nodeRegistration:
  criSocket: unix:///run/containerd/containerd.sock
  imagePullPolicy: IfNotPresent
  imagePullSerial: true
timeouts:
  controlPlaneComponentHealthCheck: 4m0s
---
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
kubernetesVersion: v1.36.0
controlPlaneEndpoint: "k8s-api.internal:6443"
encryptionAlgorithm: ECDSA-P256
caCertificateValidityPeriod: 87600h0m0s
certificateValidityPeriod: 8760h0m0s
networking:
  podSubnet: "10.244.0.0/16"
  serviceSubnet: "10.96.0.0/12"
apiServer:
  extraArgs:
  - name: "audit-log-path"
    value: "/var/log/kubernetes/audit.log"
  - name: "enable-admission-plugins"
    value: "NodeRestriction"
etcd:
  local:
    dataDir: /var/lib/etcd
---
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
cgroupDriver: systemd
failCgroupV1: true
rotateCertificates: true
```

上面这份由三个 YAML 文档拼成的清单，精准体现了现代 `v1beta4` 规范的四处重要改进：第一，`extraArgs` 从过去容易互相覆盖重复键的字符串映射改成了 `{name, value}` 结构化列表，哪怕需要传递多值参数也能严格保序；第二，`timeouts` 把过去散落在不同位置的等待超时统一收拢，清晰定义了 `controlPlaneComponentHealthCheck` 的健康探测窗口；第三，`encryptionAlgorithm` 支持直接声明采用 `ECDSA-P256`、`RSA-2048` 或更高强度的非对称密钥算法，并可通过 `certificateValidityPeriod` 与 `caCertificateValidityPeriod` 显式约束叶证书与根证书的生命周期；第四，内嵌的 `KubeletConfiguration` 从初始化零号时刻起就把 `cgroupDriver: systemd`、`failCgroupV1: true` 和客户端证书自动轮换 `rotateCertificates: true` 固化成全集群节点的统一基线。

当你敲下 `kubeadm init --config kubeadm-config.yaml` 之后，`kubeadm` 内部（对应 Kubernetes 源码 `cmd/kubeadm/app/phases/` 目录）并不会一锅炖地乱写文件，而是严格按照一条模块化、支持按阶段独立执行或跳过的流水线依次推进。

你可以随时在终端执行 `kubeadm init phase --help` 查看全部子阶段，或者在企业离线/外部 CA 托管场景下单独调用 `kubeadm init phase certs all` 与 `kubeadm init phase control-plane apiserver`，把整套自举过程拆解成可控的原子动作。

第一站是 `preflight`（环境预检阶段），它是帮你在真正修改系统状态之前集中排雷的第一道防线。在这一步，`kubeadm` 会依次核查：宿主机内核参数是否开启了 `net.ipv4.ip_forward=1` 与 `br_netfilter`、节点是否处于 Cgroups v2 统一层级（v1.35+ 检测到 legacy Cgroups v1 且 `failCgroupV1: true` 时直接报错阻断）、`swap` 配置是否合规、节点主机名是否满足 RFC 1123 标准 DNS 命名规范、`kubeadm` 与宿主机 `kubelet` 的版本偏差是否在允许范围、`unix:///run/containerd/containerd.sock` CRI 接口是否连通、`ip`/`mount`/`conntrack`/`ebtables`/`socat` 工具是否就位，以及 `6443`（API Server）、`10259`（Scheduler HTTPS）、`10257`（Controller Manager HTTPS）、`10250`（kubelet）和 `2379/2380`（本地 `etcd`）这些核心端口是否干净未被占用。需要明确的是，在现代 Kubernetes 版本里，`kube-scheduler` 和 `kube-controller-manager` 的非安全 HTTP 端口（`10251`/`10252`）早已彻底移除，预检盯住的是加密 HTTPS 端口。

预检全部亮绿灯后，第二站立刻进入 `certs`（PKI 证书树生成阶段）。由于整个 Kubernetes 控制平面的组件之间全部采用双向 TLS（mTLS）通信，`kubeadm` 会在控制节点 `/etc/kubernetes/pki/` 目录下自动签发一整套结构严密的证书体系，我们可以先用一条命令把这棵目录树打印出来看个全貌：

```bash
$ ls -la /etc/kubernetes/pki /etc/kubernetes/pki/etcd
/etc/kubernetes/pki:
apiserver-etcd-client.crt     apiserver-kubelet-client.crt  ca.crt              front-proxy-client.crt  sa.pub
apiserver-etcd-client.key     apiserver-kubelet-client.key  ca.key              front-proxy-client.key
apiserver.crt                 apiserver.key                 front-proxy-ca.crt  front-proxy-ca.key
apiserver.csr                 front-proxy-ca.key            sa.key

/etc/kubernetes/pki/etcd:
ca.crt  ca.key  healthcheck-client.crt  healthcheck-client.key  peer.crt  peer.key  server.crt  server.key
```

看着上面十几个文件很容易眼花，其实你只需要抓住一个核心架构：**`kubeadm` 在 `/etc/kubernetes/pki/` 中划出了三座彼此隔离的 CA 信任岛，外加一对 Token 签名密钥对。**

第一座信任岛是集群主根 CA（`ca.crt`/`ca.key`），它签发对外的 `apiserver.crt`（把控制面 VIP、节点 IP、`kubernetes.default.svc` 和 Service 网段首个 IP 如 `10.96.0.1` 全部写进 SAN 列表）、供 API Server 主动反向连 `kubelet` 获取容器日志或执行 `kubectl exec` 流操作的 `apiserver-kubelet-client.crt`，以及各控制面客户端证书。

第二座信任岛是聚合层代理 CA（`front-proxy-ca.crt`/`front-proxy-ca.key`），专门用来签发 `front-proxy-client.crt`，让主 API Server 在反向代理转发 `/apis/metrics.k8s.io` 等聚合 API 请求时能证明自己作为可信前端代理的身份，防止与集群普通用户证书混用。

第三座信任岛是存储层的 `etcd` CA（`etcd/ca.crt`/`etcd/ca.key`），独立负责 `etcd` 节点间的 `peer.crt`、对外服务的 `server.crt`、健康检查证书和专供 API Server 连存储的 `apiserver-etcd-client.crt`，确保即便控制面换用 External etcd 时证书边界依然清清楚楚。

至于最后的 `sa.key` 和 `sa.pub`，它们根本不是 TLS 证书，而是一对私钥与公钥——`kube-controller-manager` 拿着 `sa.key` 给每个 Pod 签发 ServiceAccount JWT Token，`kube-apiserver` 则拿着 `sa.pub` 验证 Token 真伪。

这里还有一条在金融或强安全合规生产环境里非常实用的隐藏能力：如果安全规范严禁把根 CA 私钥 `ca.key` 留在任何集群节点硬盘上，你完全可以先在离线堡垒机上生成好各级根证书和叶证书，或者仅保留子 CA 证书提前放进 `/etc/kubernetes/pki/` 目录；`kubeadm` 在执行 `certs` 阶段时只要检测到目标路径已经存在有效证书，就会自动跳过生成步骤并无缝进入外部 CA 托管模式。日常运维中，你可以随时执行下面这条命令核查全套证书与内置配置的有效期：

```bash
$ sudo kubeadm certs check-expiration
CERTIFICATE                EXPIRES                  RESIDUAL TIME   CERTIFICATE AUTHORITY   EXTERNALLY MANAGED
admin.conf                 Dec 16, 2027 12:00 UTC   364d            ca                      no
apiserver                  Dec 16, 2027 12:00 UTC   364d            ca                      no
apiserver-etcd-client      Dec 16, 2027 12:00 UTC   364d            etcd-ca                 no
apiserver-kubelet-client   Dec 16, 2027 12:00 UTC   364d            ca                      no
controller-manager.conf    Dec 16, 2027 12:00 UTC   364d            ca                      no
etcd-healthcheck-client    Dec 16, 2027 12:00 UTC   364d            etcd-ca                 no
etcd-peer                  Dec 16, 2027 12:00 UTC   364d            etcd-ca                 no
etcd-server                Dec 16, 2027 12:00 UTC   364d            etcd-ca                 no
front-proxy-client         Dec 16, 2027 12:00 UTC   364d            front-proxy-ca          no
scheduler.conf             Dec 16, 2027 12:00 UTC   364d            ca                      no
super-admin.conf           Dec 16, 2027 12:00 UTC   364d            ca                      no

CERTIFICATE AUTHORITY      EXPIRES                  RESIDUAL TIME   EXTERNALLY MANAGED
ca                         Dec 13, 2036 12:00 UTC   9y              ca                      no
etcd-ca                    Dec 13, 2036 12:00 UTC   9y              etcd-ca                 no
front-proxy-ca             Dec 13, 2036 12:00 UTC   9y              front-proxy-ca          no
```

从上面这份清单的最后一列 `EXTERNALLY MANAGED` 也能印证刚才说的三座信任岛：十一张叶证书及配置文件默认有效期为一年，分别清晰地归属 `ca`、`etcd-ca` 与 `front-proxy-ca` 三个签发权威，而底部的三张根 CA 证书默认寿命则长达十年，当某张叶证书接近到期时，管理员只需运行 `kubeadm certs renew all` 就能在控制节点原地完成续签而无需改动根 CA。

证书落盘之后，第三站是 `kubeconfig`（身份配置生成阶段）。`kubeadm` 会把服务端地址、根证书摘要与对应的客户端证书打包写进 `/etc/kubernetes/*.conf` 文件里。

细心的工程师在现代 Kubernetes v1.29 至 v1.37 节点上查看 `/etc/kubernetes/` 目录时，会留意到里面比老版本多出了一个名叫 `super-admin.conf` 的文件。这并不是多余的备份，而是社区针对 `system:masters` 超级特权组无法被 RBAC 约束的隐患做出的重要拆分：新生成的常规 `admin.conf` 绑定的是受 RBAC 管辖的 `O=kubeadm:cluster-admins` 组，而把拥有绕过一切 RBAC 检查特权的 `O=system:masters` 证书单独隔离进了应急逃生文件 `super-admin.conf` 中，方便管理员在集群初始化完成并确认 RBAC 正常后，立刻把 `super-admin.conf` 从节点抽离到离线保险库保管。

为了方便你在排查控制面认证异常或检查证书到期时快速对照，我把 `/etc/kubernetes/` 下的核心证书与配置边界整理成了下面这张表。

| 路径或文件 | 所属信任域 / 签发者 | 主体身份（CN / O）或用途 | 核心安全与边界说明 |
| :--- | :--- | :--- | :--- |
| `/etc/kubernetes/pki/ca.{crt,key}` | 集群主根 CA（自签或外部导入） | 签发控制面服务端与节点客户端证书 | 默认有效期 10 年；若外部托管可不在节点保留 `ca.key` |
| `/etc/kubernetes/pki/front-proxy-ca.*` | 聚合层独立 CA | 签发 `front-proxy-client`（Aggregation Layer） | 仅用于主 API Server 反向代理至扩展 APIServer |
| `/etc/kubernetes/pki/etcd/ca.*` | 存储层独立 CA | 签发 `etcd` `server`、`peer` 与 `apiserver-etcd-client` | 隔离集群用户与存储节点认证域，保护 `etcd` 访问边界 |
| `/etc/kubernetes/pki/sa.{key,pub}` | 非 X.509 密钥对 | 签发与校验 ServiceAccount JWT Token | 私钥仅由 `kube-controller-manager` 持有，公钥给 API Server 验签 |
| `/etc/kubernetes/admin.conf` | 集群主根 CA 签发 | `O=kubeadm:cluster-admins, CN=kubernetes-admin` | 日常管理员凭证，受 RBAC 规则约束可被审计或收窄权限 |
| `/etc/kubernetes/super-admin.conf` | 集群主根 CA 签发 | `O=system:masters, CN=kubernetes-super-admin` | 应急 Break-glass 凭证，绕过 RBAC；初始化后应移至离线安全处 |
| `/etc/kubernetes/controller-manager.conf` | 集群主根 CA 签发 | `CN=system:kube-controller-manager` | 供控制器管理器以受限身份连入本地或负载均衡 API Server |
| `/etc/kubernetes/scheduler.conf` | 集群主根 CA 签发 | `CN=system:kube-scheduler` | 供调度器监听未调度 Pod 并写入 `pods/binding` 子资源 |

准备好钥匙和门禁卡之后，第四站便迎来了整套自举过程最精妙的破局点：`kubelet-start`、`control-plane` 与 `etcd` 阶段。

此时，宿主机上的 `containerd` 已经运行，`kubelet` 马上也要按新配置启动了，但集群里依然没有任何 API Server 在监听 `6443` 端口。`kubeadm` 究竟靠什么机制，让一个本该听命于 API Server 的节点代理 `kubelet`，在没有 API Server 的时候先把它自己给启动起来呢？

答案就藏在 `kubelet` 内置的一项特殊本地工作机制里：Static Pod（静态 Pod）。

在 `kubelet-start` 阶段，`kubeadm` 会把宿主机 `/var/lib/kubelet/config.yaml` 里的 `staticPodPath` 字段指向 `/etc/kubernetes/manifests`；紧接着在 `control-plane` 和 `etcd` 阶段，`kubeadm` 直接在这个本地目录里生成四个标准的 Pod YAML 清单：`etcd.yaml`、`kube-apiserver.yaml`、`kube-controller-manager.yaml` 和 `kube-scheduler.yaml`。

我们直接来看一眼现代集群里 `/etc/kubernetes/manifests/kube-apiserver.yaml` 的核心片段，你一眼就能看透静态 Pod 的运行逻辑：

```yaml
apiVersion: v1
kind: Pod
metadata:
  labels:
    component: kube-apiserver
    tier: control-plane
  name: kube-apiserver
  namespace: kube-system
spec:
  containers:
  - command:
    - kube-apiserver
    - --advertise-address=10.0.1.10
    - --authorization-mode=Node,RBAC
    - --client-ca-file=/etc/kubernetes/pki/ca.crt
    - --etcd-cafile=/etc/kubernetes/pki/etcd/ca.crt
    - --etcd-certfile=/etc/kubernetes/pki/apiserver-etcd-client.crt
    - --etcd-keyfile=/etc/kubernetes/pki/apiserver-etcd-client.key
    - --etcd-servers=https://127.0.0.1:2379
    - --service-account-key-file=/etc/kubernetes/pki/sa.pub
    - --tls-cert-file=/etc/kubernetes/pki/apiserver.crt
    - --tls-private-key-file=/etc/kubernetes/pki/apiserver.key
    image: registry.k8s.io/kube-apiserver:v1.36.0
    livenessProbe:
      httpGet:
        host: 127.0.0.1
        path: /livez
        port: 6443
        scheme: HTTPS
    name: kube-apiserver
    volumeMounts:
    - mountPath: /etc/kubernetes/pki
      name: k8s-certs
      readOnly: true
  hostNetwork: true
  priorityClassName: system-node-critical
  volumes:
  - hostPath:
      path: /etc/kubernetes/pki
      type: DirectoryOrCreate
    name: k8s-certs
```

这段清单里有四个极其关键的工程细节：第一，镜像来自社区统一的 `registry.k8s.io/kube-apiserver:v1.36.0`，容器内直接以二进制命令行参数启动服务；第二，Pod 显式声明了 `hostNetwork: true`，因为此时整个集群的 CNI 网络插件还没部署，`kube-apiserver` 和 `etcd` 必须直接绑定宿主机网卡上的 `6443` 与 `2379` 端口才能互通；第三，`volumeMounts` 直接把宿主机刚刚生成的 `/etc/kubernetes/pki` 目录通过 `hostPath` 只读挂载进容器内部（注意静态 Pod 在零号时刻不能引用来自 API Server 的 `ConfigMap` 或 `Secret` 卷，否则在 API Server 还没启动时永远挂不上卷）；第四，也是最核心的一点——**Static Pod 的核心在于 `kubelet` 直接监听本地清单并经 CRI 拉起容器，完全不依赖尚未就绪的 API Server。**

当 `kubelet` 内部的本地配置源模块（对应源码 `pkg/kubelet/config/file.go`）扫描到 `/etc/kubernetes/manifests/` 里的清单文件后，它会基于文件名、命名空间和当前节点名拼出一个确定性的本地 Pod 标识与哈希，随即直接向本机 `containerd` 发起 `RunPodSandbox` 与 `CreateContainer` 调用，把 `etcd` 与控制平面容器原地拉起来。如果你在 `kubeadm init` 刚刚把文件写入磁盘、而 `kube-apiserver` 尚未就绪的那几十秒空窗期登录节点执行 `crictl ps`，就会清楚看到容器运行时已经实打实把 `etcd` 与 `kube-apiserver` 沙箱拉了起来，尽管此时任何 `kubectl` 命令都还会返回连接拒绝。

当 `etcd` 与 `kube-apiserver` 两个容器通过 `containerd` 在宿主机上启动起来并开始监听本地端口后，真正打破「先有鸡还是先有蛋」循环的那一环随即合拢。下面这张时序图完整呈现了 `kubeadm init` 从本地文件自举到反向注册 Mirror Pod 的全部闭环。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant KA as "kubeadm init"
    participant FS as "宿主机 /etc/kubernetes/manifests"
    participant KL as "宿主机 kubelet (systemd)"
    participant CD as "containerd (CRI)"
    participant API as "kube-apiserver Static Pod"

    KA->>FS: "1. preflight + 生成 PKI 树与 kubeconfig"
    KA->>KA: "2. 写 kubelet 配置并重启 systemd kubelet"
    KA->>FS: "3. 写入 etcd.yaml 与 apiserver/cm/scheduler.yaml"
    KL->>FS: "4. Watch 本地 staticPodPath 发现清单"
    KL->>CD: "5. 不经 API Server，直接 CRI RunPodSandbox + CreateContainer"
    CD-->>API: "6. 拉起 etcd 与 kube-apiserver 监听 127.0.0.1:6443"
    KA->>API: "7. wait-control-plane 轮询 /livez 与 /readyz 就绪"
    KL->>API: "8. kubelet 连上 API Server 并创建只读 Mirror Pod"
    KA->>API: "9. upload-config / mark-control-plane / bootstrap-token / addons"
```

图 2 kubeadm init 借助 Static Pod 与 Mirror Pod 打破控制面自举循环的时序流程

如上图所示，当 `kube-apiserver` 在 `6443` 端口就绪之后，`kubelet` 终于凭借 `/etc/kubernetes/kubelet.conf` 连上了自己亲手拉起来的 API Server，并立刻执行一个经常让人困惑的动作：它在 API Server 的 `kube-system` 命名空间里创建出名字带节点后缀的 Pod 对象，例如 `kube-apiserver-cp-01` 和 `etcd-cp-01`。

这种由 `kubelet` 反向向 API Server 汇报创建的映射对象，在 Kubernetes 里有个专门的名称，叫作 Mirror Pod（镜像 Pod）。

Mirror Pod 存在的唯一意义是「可观测性」——它让你可以通过标准的 `kubectl get pods -n kube-system` 或 `kubectl logs kube-apiserver-cp-01` 命令看见这些本地静态容器的运行状态和日志。不过这里有一条生产运维必须记牢的铁律：**Mirror Pod 是完全只读的观察投影，它的唯一真相源依然是控制节点磁盘 `/etc/kubernetes/manifests/` 里的本地 YAML 文件。**

你在排查问题时如果对它的注解留过心，就能直接看到 `kubernetes.io/config.source: file` 与 `kubernetes.io/config.mirror` 这两条特殊标记。而且 Static Pod 的运行完全绕开了 `kube-scheduler` 的调度循环与节点污点约束，哪怕节点刚刚启动还没配置好 CNI、或者节点已经被打上 `NoSchedule` 污点，本机 `kubelet` 依然会义无反顾地把 Static Pod 拉起来——这正是为什么当 `kube-scheduler` 自己挂掉时，控制节点上的 `kube-apiserver` 和 `etcd` 依然能够原地自愈重启。

正因为控制权不在 API Server 手里，假如你手误敲了一条 `kubectl delete pod kube-apiserver-cp-01 -n kube-system`，会发现删完不到一秒之内它又重新冒了出来——并不是控制器替你重建了容器，而是 `kubelet` 发现自己汇报上去的 Mirror Pod 记录不见了而本地文件依然安然无恙，于是立刻顺手重新注册了一遍镜像记录。真正要调整静态 Pod 的启动参数或触发重建，永远是修改宿主机 `/etc/kubernetes/manifests/` 下的文件，`kubelet` 监听到文件哈希变化后会自动在原地销毁旧容器并用新参数拉起新容器。

完成控制面自举等待（`wait-control-plane` 探测 `/livez` 与 `/readyz`）之后，`kubeadm init` 顺手收尾最后四步：通过 `upload-config` 把本次的 `ClusterConfiguration` 与 `KubeletConfiguration` 分别存进 `kube-system` 命名空间下的 `kubeadm-config` 和 `kubelet-config` 两个 ConfigMap 里（这一步确保了集群配置不会孤立散落在第一台主控节点的硬盘上——此后新加入的控制面节点与工作节点只需拉取这两份 ConfigMap 即可对齐同一套基线，未来执行 `kubeadm upgrade` 时也不必翻找当初的初始化 YAML 文件）；通过 `mark-control-plane` 给本机打上 `node-role.kubernetes.io/control-plane` 标签与 `NoSchedule` 污点（防止普通业务 Pod 误调度到控制面抢占资源）；通过 `bootstrap-token` 生成初始接入凭证并签名 `cluster-info`；最后通过 `addon` 部署 `CoreDNS` 与 `kube-proxy`（如果你规划接入 Cilium 等 eBPF 无 `kube-proxy` 方案，在 `v1beta4` 配置里设 `proxy.disabled: true` 即可在零号时刻干净跳过）。

我们可以直接在初始化完成后的主控节点上查一眼 `kubeadm-config` 这只 ConfigMap 里到底存了什么：

```bash
$ kubectl -n kube-system get cm kubeadm-config -o yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: kubeadm-config
  namespace: kube-system
data:
  ClusterConfiguration: |
    apiServer: {}
    apiVersion: kubeadm.k8s.io/v1beta4
    clusterName: kubernetes
    controlPlaneEndpoint: k8s-api.internal:6443
    kubernetesVersion: v1.36.0
    networking:
      dnsDomain: cluster.local
      podSubnet: 10.244.0.0/16
      serviceSubnet: 10.96.0.0/12
```

从上面的输出可以看出，`kubeadm` 在完成零号时刻的自举使命后，立刻顺手把自身也融入了 Kubernetes 「以 `etcd` 作为唯一真相源」的声明式体系中——集群自身的拓扑、网络网段与版本号不再依赖某台控制机上的本地配置备份，而是变成了集群内的标准 API 对象。

```bash
$ kubectl get pods -n kube-system -o wide
NAME                              READY   STATUS    RESTARTS   AGE   IP          NODE
coredns-6f9f4b7c9d-4x8k2          1/1     Running   0          42s   10.244.0.2  cp-01
coredns-6f9f4b7c9d-9m7pq          1/1     Running   0          42s   10.244.0.3  cp-01
etcd-cp-01                        1/1     Running   0          58s   10.0.1.10   cp-01
kube-apiserver-cp-01              1/1     Running   0          58s   10.0.1.10   cp-01
kube-controller-manager-cp-01     1/1     Running   0          58s   10.0.1.10   cp-01
kube-proxy-v8n4w                  1/1     Running   0          40s   10.0.1.10   cp-01
kube-scheduler-cp-01              1/1     Running   0          58s   10.0.1.10   cp-01
```

在上面这组刚完成 `kubeadm init` 的输出里（前提是已经随后应用了 CNI 网络插件让 `CoreDNS` 就绪），你能清晰看到控制平面自举的最终格局：前面带节点名 `-cp-01` 后缀的四只 Pod 正是 `kubelet` 汇报上来的 Static Pod 镜像，而 `coredns` 和 `kube-proxy` 则是通过标准 API 提交的普通编排负载。

## kubeadm join 与 TLS Bootstrap：工作节点如何安全拿到第一张身份证

第一台控制面节点已经稳稳站住了脚跟，不过，一座真正的集群绝不可能只靠一台控制节点干活。现在，机房里新上架了一百台裸金属工作节点，每一台上都只刚装好了 `containerd` 与 `kubelet`，硬盘里既没有集群的 `ca.crt` 根证书，也没有任何属于自己的 `kubelet.conf` 客户端证书。

如果让你把一百台节点拉进集群，你会怎么解决这个信任启动难题呢？

最偷懒但最危险的做法，当然是写个脚本把控制面节点 `/etc/kubernetes/pki/ca.key` 直接通过 SSH 拷到一百台工作节点上，让它们自己给自己签客户端证书；稍好一点的做法，是在中控机上提前批处理生成好一百套公私钥和 `kubelet.conf` 再分别传过去——可一旦你这么做，要么暴露了全集群最致命的根私钥（任何一台边缘工作节点被攻破，攻击者都能伪造整个集群的 `system:masters` 超级证书），要么根本无法适应云环境弹性伸缩组随生随灭的自动化扩容节奏。

为了彻底堵死私钥扩散的风险，**Kubernetes 设计了一套基于「双重信任锚定 + CSR 异步签发」的机制来解决节点零凭证入网难题，这就是 TLS Bootstrap。**

当你在一台全新工作节点上执行下面这条由 `kubeadm init` 打印出的接入指令时，新节点必须在零凭证的荒漠里同时回答两个安全拷问：

```bash
$ sudo kubeadm join 10.0.1.10:6443 \
    --token 7a9x2k.m4p8q1r9t2v5w7z3 \
    --discovery-token-ca-cert-hash sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
```

第一个拷问是集群发现与服务端鉴权（Discovery）：我对面连上的这个 `10.0.1.10:6443` 到底是不是真正的集群 API Server，还是半路上某个劫持了流量的中间人攻击者？

第二个拷问是节点入网与客户端颁证（TLS Bootstrap）：即便确认对面是真的 API Server，我自己手里现在没有 mTLS 证书，API Server 又凭什么相信我是一个合法的接入节点、愿意给我签发代表 `system:node:<nodeName>` 身份的正式客户端证书呢？

我们先拆解第一个拷问，看一看 `kubeadm join` 到底靠什么防住中间人攻击。

还记得刚才 `kubeadm init` 倒数第二步执行的 `bootstrap-token` 吗？`kubeadm` 在 `kube-system` 命名空间里创建了一只类型为 `bootstrap.kubernetes.io/token` 的 Secret，里面包含由 6 位公开前缀 `token-id`（比如 `7a9x2k`）与 16 位秘密口令 `token-secret`（比如 `m4p8q1r9t2v5w7z3`）拼接而成的 Bootstrap Token，默认有效期只有 24 小时；我们可以直接查看控制面里这枚 Secret 的真实字段结构：

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: bootstrap-token-7a9x2k
  namespace: kube-system
type: bootstrap.kubernetes.io/token
stringData:
  token-id: "7a9x2k"
  token-secret: "m4p8q1r9t2v5w7z3"
  expiration: "2026-12-17T20:00:00Z"
  usage-bootstrap-authentication: "true"
  usage-bootstrap-signing: "true"
  auth-extra-groups: "system:bootstrappers:kubeadm:default-node-token"
```

在上面这几个字段里，`usage-bootstrap-authentication` 允许它充当临时接入凭据，`usage-bootstrap-signing` 授权它参与集群发现信息的签名，而 `auth-extra-groups` 则将这枚 Token 死死绑定进 `system:bootstrappers:kubeadm:default-node-token` 这组极低权限的引导用户组中。

与此同时，`kubeadm` 还在 `kube-public` 命名空间里写入了一个允许匿名读取的特殊 ConfigMap，名叫 `cluster-info`。

```bash
$ kubectl -n kube-public get configmap cluster-info -o yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: cluster-info
  namespace: kube-public
data:
  jws-kubeconfig-7a9x2k: eyJhbGciOiJIUzI1NiIsImtpZCI6IjdhOXgyayJ9..c2lnbmF0dXJlLWV4YW1wbGU
  kubeconfig: |
    apiVersion: v1
    clusters:
    - cluster:
        certificate-authority-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t...
        server: https://10.0.1.10:6443
      name: ""
    contexts: []
    current-context: ""
    kind: Config
```

仔细看上面 YAML 里的 `data` 区块，一共藏着两个字段：`kubeconfig` 明文放着服务端地址与集群根 CA 证书 `ca.crt`，而 `jws-kubeconfig-7a9x2k` 则是一段由 `kube-controller-manager` 里的 `bootstrap-signer` 控制器实时算出来的签名。

为什么一个连未认证匿名用户都能 `GET` 的公开 ConfigMap 竟然敢用来分发集群根证书呢？秘密就在于工作节点手里握着的两把密码学校验锁。

第一把锁是 JWS（JSON Web Signature）对称签名校验：`bootstrap-signer` 控制器在控制面使用 Bootstrap Token 里的密钥部分 `m4p8q1r9t2v5w7z3` 对 `kubeconfig` 字段做了 HMAC-SHA256 签名并填进 `jws-kubeconfig-7a9x2k`。新节点拿到 `cluster-info` 后，在本地用命令行传入的同一份 Token 口令重新验算 HMAC-SHA256 签名——没有掌握 `token-secret` 的中间人根本伪造不出合法签名。

第二把锁更加坚固，也就是命令参数里那长串 `--discovery-token-ca-cert-hash sha256:...`：Root CA 公钥指纹固定（SPKI Pinning）。它是对控制面 `/etc/kubernetes/pki/ca.crt` 证书中 `SubjectPublicKeyInfo`（SPKI）DER 编码字节流计算出的 SHA-256 哈希值（运维排障时你完全可以在控制面执行 `openssl x509 -pubkey -in /etc/kubernetes/pki/ca.crt | openssl rsa -pubin -outform der 2>/dev/null | openssl dgst -sha256` 当场复算出来）。新节点解析出 `cluster-info` 里的 `ca.crt` 后，不仅验证 JWS 签名，还会在本地提取它的公钥计算 SHA-256 摘要，必须与你敲进命令行里的指纹一字不差才肯信任。

> [!warning] 注意：切勿在生产环境开启 `--discovery-token-unsafe-skip-ca-verification`
> 如果你在自动化脚本里图省事省略了 `--discovery-token-ca-cert-hash` 并硬塞上 `--discovery-token-unsafe-skip-ca-verification` 参数，工作节点在首次拉取 `cluster-info` 时就会直接跳过 TLS 根证书校验和 SPKI 指纹核对，一旦遭遇内网 ARP 欺骗或 BGP 劫持，节点会把伪造的 `ca.crt` 当成集群真相收下。每次需要追加节点且旧 Token 过期时，正确做法是在控制面重新运行 `kubeadm token create --print-join-command` 生成带新哈希和短时效 Token 的完整接入命令。

通过上面这两把锁确认了控制面的真身并把合法的 `ca.crt` 写入本地 `/etc/kubernetes/pki/ca.crt` 后，新节点已经解决了「信任服务端」的难题；紧接着，它开始向着第二个拷问推进：正式申请属于自己的客户端证书。

`kubeadm join` 会先把集群地址、刚拿到的 `ca.crt` 以及那枚临时的 Bootstrap Token 写进工作节点上一个短暂存在的过渡配置文件：`/etc/kubernetes/bootstrap-kubelet.conf`，然后重启宿主机上的 `kubelet` 进程。

此时，`kubelet` 发现自己还没有正式的 `/etc/kubernetes/kubelet.conf`，于是自动退回阅读 `bootstrap-kubelet.conf`，以一个受严格限制的临时引导身份（用户名为 `system:bootstrap:7a9x2k`，归属 RBAC 组 `system:bootstrappers:kubeadm:default-node-token`）连上 API Server。

需要特别指出的是，这枚 Bootstrap Token 在集群里的权限被关在了一只极其狭小的笼子里：`kubeadm` 在初始化集群时会自动创建四条职责分明的 RBAC 绑定规则，把整套自动入网授权链切得清清楚楚。

第一条绑定是 `kubeadm:get-nodes`（或 `kubeadm:bootstrap-signer-clusterinfo`），仅向未认证匿名请求敞开读取 `kube-public/cluster-info` 这唯一一只 ConfigMap 的大门；第二条绑定 `kubeadm:kubelet-bootstrap` 把引导组 `system:bootstrappers:kubeadm:default-node-token` 关联到内置角色 `system:node-bootstrapper`，只允许它对 `certificatesigningrequests` 资源执行 `create`、`get`、`list`、`watch` 四个动作——哪怕一个外部攻击者偷走了一枚尚未过期的 Bootstrap Token，他也读不到集群里任何业务的 Secret、看不到任何 Pod 列表，更无法往集群里调度恶意容器；第三条绑定 `kubeadm:node-autoapprove-bootstrap` 授权 `csrapproving` 控制器对引导组提交的合法节点 CSR 自动放行；第四条绑定 `kubeadm:node-autoapprove-certificate-rotation` 则把 `system:nodes` 组连接到 `selfnodeclient` 规则上，让已经拿到正式身份证的节点日后能凭老证书自己续签新证书。

与此同时，在控制面运行 `kube-controller-manager` 内部还有一个叫作 `tokencleaner` 的清理控制器会持续巡检所有 Bootstrap Secret 的 `expiration` 时间戳，一旦超过默认 24 小时寿命就会立即将其从 `etcd` 中自动抹除；如果你在批量扩缩容完毕后希望进一步收缩暴露窗口，也可以随时在控制面执行 `kubeadm token list` 和 `kubeadm token delete <token-id>` 提前吊销已不再使用的引导令牌。

紧接着，`kubelet` 在工作节点本地内存里自己生成一对非对称公私钥——这里请务必记住：**节点私钥从诞生那一刻起就永远不会离开这台工作节点半步**——然后拿着公钥构造出一个 `CertificateSigningRequest`（CSR）证书签名请求对象，在主题字段里写明期望身份 `CN=system:node:<nodeName>` 与节点所属组 `O=system:nodes`，签名者指定为 `kubernetes.io/kube-apiserver-client-kubelet`，通过刚才的临时连接提交给 API Server。

CSR 对象写入 `etcd` 后，运行在 `kube-controller-manager` 里的两位控制器随即接力上场：第一位叫作 `csrapproving` 自动审批控制器（受 `system:certificates.k8s.io:certificatesigningrequests:nodeclient` 规则授权），它会检查这条 CSR 的提交者是否确实属于受信任的 `system:bootstrappers` 引导组、申请的 `Organization` 是否为 `system:nodes`、`CommonName` 是否严格以 `system:node:` 开头且密钥用途仅限客户端认证（`client auth`）；全部合规后立刻在 CSR 状态里盖上 `Approved` 印章。第二位叫作 `csrsigning` 签名控制器，它一看到 `Approved` 标记且签名者匹配自己托管的集群 CA，立刻取出 `ca.key` 完成 X.509 签名并把签发好的正式证书回写进 CSR 的 `status.certificate` 字段里。

一直在 Watch 这条 CSR 对象的 `kubelet` 收到结果后，把签好的正式客户端证书和本地私钥落盘存进 `/var/lib/kubelet/pki/` 目录（写入带时间戳的 `kubelet-client-<timestamp>.pem` 文件，并把软链接 `/var/lib/kubelet/pki/kubelet-client-current.pem` 原子切换过去），重写永久的 `/etc/kubernetes/kubelet.conf` 指向这把新身份证，随手抹除临时的 `/etc/kubernetes/bootstrap-kubelet.conf`，然后干脆地断开临时 Token 连接，切换成正儿八经的双向 TLS（mTLS）通道向 API Server 报到注册节点。因为指向的是软链接指针，未来证书轮换时 `kubelet` 甚至不需要重启主进程即可在内存里热加载新证书。

下面这张时序图完整串起了 `kubeadm join` 从零凭证发现、双重加密校验到 CSR 自动签发与交接的全过程，你可以对照图里的编号逐跳复盘。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant N as "新工作节点 kubeadm / kubelet"
    participant API as "kube-apiserver"
    participant CM as "kube-controller-manager"

    N->>API: "1. 匿名拉取 kube-public/cluster-info ConfigMap"
    API-->>N: "返回 API 端点、ca.crt 与 JWS 签名"
    N->>N: "2. 校验 HMAC-SHA256 JWS 签名与 SPKI SHA256 哈希"
    N->>N: "3. 写本地 ca.crt 与临时 bootstrap-kubelet.conf"
    N->>N: "4. 本地生成私钥 (私钥永不出节点) 并构造 CSR"
    N->>API: "5. 携带 Bootstrap Token 提交 CSR (CN=system:node:worker-01)"
    API-->>CM: "6. csrapproving 校验 system:bootstrappers 与 CN/O 格式"
    CM->>API: "7. 自动 Approve 并由 csrsigning 用 ca.key 签发证书"
    N->>API: "8. Watch 取回签名证书并写入永久 kubelet.conf"
    N->>N: "9. 删除 bootstrap-kubelet.conf，切至 mTLS 与定期轮换"
```

图 3 kubeadm join 集群发现双重校验与 TLS Bootstrap 签发客户端证书时序

从上图中不难看出，哪怕整个过程没有人工插手、没有传过一次 `ca.key`，每一台新加入的工作节点都安全拿到了独属于自己的 `system:node:<nodeName>` mTLS 身份。**TLS Bootstrap 用极窄权限的短期 Token 与公钥指纹固定，换取了根私钥永不离开控制平面的安全底线。**

而在真正投入运行之后，这把身份还会受到我们在 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|06 API Server 安全与准入防线]] 中详细剖析过的 `Node` 授权器与 `NodeRestriction` 准入插件的严密看守，确保每台节点只能读写分配给自己的 Pod 与挂载卷，绝对无法跨节点越权修改其它机器的标签、污点或读取无关命名空间的密钥。

更进一步，我们还要顺着两条异常分支推演一下线上排障时的常见故障点：第一条异常是 Bootstrap Token 超过 24 小时有效期或控制面未同步时间，节点执行 `kubeadm join` 时会在提交 CSR 一环立刻收到 `401 Unauthorized`，此时只需重新签发短效 Token 即可恢复；第二条异常是当控制面 `kube-controller-manager` 异常挂起或没有加载集群签名私钥（外部 CA 模式未提供 `ca.key` 且未部署外部签发控制器）时，`kubelet` 提交的 CSR 会长期卡在 `Pending` 状态，新节点迟迟无法在 `kubectl get nodes` 里现身，此时就需要立即排查控制器管理器日志或手工审签放行。

在真实生产集群里通过终端查看和校验这套机制的运行状态非常直观，你可以结合 `kubectl get csr` 与节点证书检查命令一起核对：

```bash
$ kubeadm token create --print-join-command
kubeadm join k8s-api.internal:6443 --token 9c4v8n.x2k7p1m5q9r3t6w8 --discovery-token-ca-cert-hash sha256:9f86d08...
$ kubectl get csr
NAME        AGE   SIGNERNAME                                    REQUESTOR                      REQUESTEDDURATION   CONDITION
csr-8m2kp   12m   kubernetes.io/kube-apiserver-client-kubelet   system:bootstrap:7a9x2k        <none>              Approved,Issued
csr-r5t9q   3m    kubernetes.io/kubelet-serving                 system:node:worker-01          <none>              Pending
$ sudo openssl x509 -in /var/lib/kubelet/pki/kubelet-client-current.pem -noout -subject -issuer
subject=O = system:nodes, CN = system:node:worker-01
issuer=CN = kubernetes
```

请你仔细看上面 `kubectl get csr` 与 `openssl x509` 输出里的几处细节，这正是很多工程师排查节点入网和开启安全加固时最常遇到的问题：首先，最终落盘的证书 `subject` 里死死刻着 `O = system:nodes, CN = system:node:worker-01`，API Server 内置的 `Node` 授权器正是靠读取这两个 X.509 字段直接识别出当前请求来自哪一台工作节点；其次，第一行 `csr-8m2kp` 是节点引导时申请的客户端证书（`client-kubelet`），提交者是 `system:bootstrap:7a9x2k`，已经被控制器自动审批并签发（`Approved,Issued`），同时因为我们在 `KubeletConfiguration` 里配置了 `rotateCertificates: true`，在证书有效期走完约 70% 至 90% 之前，`kubelet` 还会直接使用它手头已有的正式 mTLS 身份向集群发起续签 CSR（走内置 `selfnodeclient` 自动审批规则），不再依赖一次性的 Bootstrap Token，从而实现节点客户端证书的终身免人工轮换。

而第二行 `csr-r5t9q` 则是当你在 `KubeletConfiguration` 里额外开启了 `serverTLSBootstrap: true` 后，`kubelet` 为自己的 `10250` 服务端接口向集群申请由 CA 签名的服务端证书（`kubelet-serving`），它的状态默认会停留在 `Pending`。

为什么 `kubelet-serving` 证书默认不给自动审批呢？原因其实在于防冒充边界：服务端证书包含节点的 IP 和主机名 SAN 字段，如果集群允许随便哪个节点提交一张带任意 IP 或控制面地址的 `kubelet-serving` 请求就自动签发，一台被攻破的边缘计算节点就可能拿着这张合法签名证书实施流量的中间人冒充；因此在生产集群里，这类服务端 CSR 要么由管理员核对请求方与 SAN 一致后执行 `kubectl certificate approve csr-r5t9q` 手工放行，要么部署专门校验证书 IP 与节点状态归属的外部控制器自动批复。

## 控制面高可用与生产边界：Stacked etcd、External etcd 与 kubeadm 的定位

讲完了单控制节点和工作节点的自举全流程，接下来我们必须正面回答一个在选型时最常被追问、也最容易停留在过时旧印象上的问题：`kubeadm` 搭建出来的集群，到底能不能用于多节点高可用的生产环境？

如果你翻看 2018 年早期的技术资料，当时的答案确实是「暂不推荐」，因为那时的 `kubeadm` 只支持单控制面节点初始化，一旦那一台主控节点宕机，整个集群控制面就会停摆。然而经过多年的演进，在今天主流的 Kubernetes v1.35 至 v1.37 时代，那个历史局限早就成为过去式——**`kubeadm` 不仅原生支持一键自举多副本高可用控制平面，甚至已经成为了上游 Cluster API（CAPI）等生产级集群生命周期平台底层共同依赖的标准化引导内核。**

要看清 `kubeadm` 是如何把多台控制面节点平稳拼成高可用集群的，我们首先得看清两个在初始化零号时刻就必须定下来的前置门槛：稳定的控制面负载均衡入口，以及安全的多节点证书共享通道。

第一个门槛是前面配置里写过的 `--control-plane-endpoint`（例如 `k8s-api.internal:6443`）。你必须在初始化第一台控制节点之前，就在几台控制面主机前面架好一台独立的四层 TCP 负载均衡器（譬如云厂商的 NLB、物理网络 VIP、两台负载均衡器配合 Keepalived + HAProxy，或者直接以 Static Pod 形态跑在各控制节点 `/etc/kubernetes/manifests/` 里的 `kube-vip` ARP/BGP 虚拟 IP 方案），把 `6443` 端口流量转发给后面的各台控制节点。需要特别注意的是，如果你在 `kubeadm init` 阶段忘了指定 `--control-plane-endpoint`，而是直接用单台控制节点私网 IP 完成了初始化，那么生成的 `kubeconfig` 和 API Server 证书 SAN 里都会锁死单机地址，后续官方并不支持直接无痛原地改造成多控制面高可用。

第二个门槛则是 `--upload-certs` 证书安全接力机制。当我们准备让第 2 台和第 3 台控制面节点加入集群时，它们不能像工作节点那样只申请一张 `system:node:*` 证书就完事——它们自己也要启动 `kube-apiserver`、`kube-controller-manager` 和本地 `etcd` 成员，这就意味着它们必须拿到集群同一套 `ca.key`、`sa.key`、`front-proxy-ca.key` 和 `etcd/ca.key`。

为了省去管理员登录每台控制面手工用 `scp` 拷贝核心私钥的风险，只要你在初始化时加上 `--upload-certs` 参数（或事后执行 `kubeadm init phase upload-certs --upload-certs`），`kubeadm` 就会在本地随机生成一把 32 字节（64 个十六进制字符）的对称加密密钥 `--certificate-key`，用 AES-GCM 算法把上述核心私钥全部加密打包，存进集群 `kube-system/kubeadm-certs` 这个只有 2 小时存活 TTL 的临时 Secret 里，然后在屏幕上输出专供控制面扩容使用的接入命令：

```bash
$ sudo kubeadm init --config kubeadm-config.yaml --upload-certs
...
You can now join any number of control-plane nodes by running the following command on each as a root:

  kubeadm join k8s-api.internal:6443 --token 7a9x2k.m4p8q1r9t2v5w7z3 \
    --discovery-token-ca-cert-hash sha256:9f86d08... \
    --control-plane --certificate-key 4a7e9b1c2d3f...
```

在第 2 台控制面节点上执行这条带着 `--control-plane` 与 `--certificate-key` 的命令后，`kubeadm` 会按部就班推进四件事：先走完常规发现与认证流程，随后在 `control-plane-prepare` 阶段拿着这把短暂存在的解密密钥从 `kubeadm-certs` Secret 中拉回并解密全部核心证书写入本地 `/etc/kubernetes/pki/`；接着在 `kubelet-start` 与 `control-plane-join` 阶段依次生成本机静态 Pod 清单、以 Learner 成员身份安全加入现有 `etcd` Raft 集群同步账本再晋升为投票成员，并把本机信息更新回 `kubeadm-config` ConfigMap 中；最后完成本机 `kubelet` 注册。需要注意的是，加入多台控制面节点时必须逐台串行执行 `kubeadm join --control-plane`，切勿让多台新节点并发抢着修改 `etcd` 成员列表以免触发 Raft 法定人数（Quorum）异常；2 小时 TTL 到期后，API Server 也会自动销毁 `kubeadm-certs` 临时 Secret，控制面私钥绝不长期滞留在集群存储里。

在具体的节点排布上，`kubeadm` 提供了两种高可用拓扑供你根据基础设施规模做取舍：Stacked etcd（堆叠式，默认）与 External etcd（外部独立式）。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    LB["四层 TCP 负载均衡 / VIP<br/>k8s-api.internal:6443"]

    subgraph STACKED["拓扑一：Stacked etcd (默认，3 节点起步)"]
        direction LR
        subgraph SN1["Control Plane 1"]
            SA1["apiserver / cm / sched"] --- SE1[("etcd member 1")]
        end
        subgraph SN2["Control Plane 2"]
            SA2["apiserver / cm / sched"] --- SE2[("etcd member 2")]
        end
        subgraph SN3["Control Plane 3"]
            SA3["apiserver / cm / sched"] --- SE3[("etcd member 3")]
        end
    end

    subgraph EXTERNAL["拓扑二：External etcd (故障域与 I/O 彻底隔离)"]
        direction LR
        subgraph CP["Control Plane 层 (无状态，可独立扩缩)"]
            EC1["CP-1: apiserver/cm/sched"]
            EC2["CP-2: apiserver/cm/sched"]
            EC3["CP-3: apiserver/cm/sched"]
        end
        subgraph ET["独立 etcd Raft 集群 (专用 NVMe 磁盘)"]
            EE1[("etcd-1")]
            EE2[("etcd-2")]
            EE3[("etcd-3")]
        end
        CP -->|"mTLS over 2379"| ET
    end

    LB --> STACKED
    LB --> CP

    classDef lb fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef cp fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef etcd fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class LB lb
    class SA1,SA2,SA3,EC1,EC2,EC3 cp
    class SE1,SE2,SE3,EE1,EE2,EE3 etcd
```

图 4 kubeadm 高可用集群中 Stacked etcd 与 External etcd 两种拓扑的故障域隔离对比

从上图中不难看出，这两种拓扑最核心的工程差异并不在于控制面自身组件代码有任何区别，而在于故障域的边界以及磁盘 I/O 账本究竟画在哪里。**Stacked etcd 优化的是部署成本与升级协同，External etcd 优化的是故障域隔离与存储写延迟。** 我把两者在生产选型时必须算清的五笔账汇总在了下面这张对比表里：

| 对比维度 | Stacked etcd（堆叠式默认拓扑） | External etcd（外部独立拓扑） |
| :--- | :--- | :--- |
| 最小节点起步数 | 3 台控制面节点即可形成双活网关与 3 成员 Raft 多数派 | 至少 6 台（3 台控制面节点 + 3 台独立 etcd 节点） |
| 故障域耦合度 | 高；单台主机宕机同时损失 1 个控制面与 1 个 etcd 成员 | 彻底隔离；控制面节点全灭也不影响外部 etcd 持久化数据 |
| 磁盘 IOPS 干扰 | 控制面组件日志、容器镜像层写操作可能挤压 etcd `fsync` 延迟 | etcd 独占本地高速 NVMe 盘与网络通道，Raft 提交延迟极稳 |
| 证书与升级协同 | 由 `kubeadm init/upgrade` 全自动协同签发、成员加减与升级 | 需先独立运维外部 `etcd` 集群证书与升级，再配置控制面接入 |
| 适用生产场景 | 中小规模企业集群、边缘集群或标准自动化托管底座 | 千节点以上大集群、高频写入场景或强隔离金融级核心集群 |

如果你计划在超大规模集群里采用 External etcd 方案，或者想彻底算清 3 节点 Stacked 集群同时挂掉 2 台机器后为什么会导致全集群冻结只读、以及如何通过独立 NVMe 盘保护 `wal-dir` 的 `fsync` 尾延迟，那么底层的 `etcd` Raft 选举、写时放大与成员替换规程就成了必须吃透的基本功，这一整套存储引擎边界与灾备演练方法，你可以在 [[中间件/ETCD/00 专栏导览|ETCD 专栏]] 中系统掌握。

顺着全生命周期再往后走一步，在集群跑起来之后的跨小版本升级环节，你更能体会到 `kubeadm` 把控制面装进 Static Pod 带来的另一重红利：整套滚动升级流程无需卸载重建集群，而是按照「先主控、后其余控制面、再排空升级工作节点」的严格序列平滑完成。

```bash
$ sudo kubeadm upgrade plan
[upgrade/config] Reading configuration from the cluster...
[upgrade/config] FYI: You can look at this config file with 'kubectl -n kube-system get cm kubeadm-config -o yaml'
...
COMPONENT                 CURRENT   TARGET
kube-apiserver            v1.36.0   v1.36.2
kube-controller-manager   v1.36.0   v1.36.2
kube-scheduler            v1.36.0   v1.36.2
kube-proxy                v1.36.0   v1.36.2
CoreDNS                   v1.12.0   v1.12.1
etcd                      3.5.21    3.5.21

You can now apply the upgrade by executing the following command:
    kubeadm upgrade apply v1.36.2
```

执行一次标准生产升级前，管理员必须先备份 `etcd` 快照与 `/etc/kubernetes/pki` 证书目录；接着在第一台控制面节点运行上面的 `kubeadm upgrade plan` 校验组件版本跨越和废弃参数（例如 v1.35+ 移除旧版运行时标志或校验 Cgroups v2 前置条件），确认无阻断告警后执行 `kubeadm upgrade apply v1.36.2`，让 `kubeadm` 原子改写第一台主控 `/etc/kubernetes/manifests/` 里的静态清单并更新 RBAC 与 CoreDNS；随后在其余控制面节点逐台运行 `kubeadm upgrade node` 同步更新静态 Pod，由前端四层负载均衡器自动把流量切走再切回，实现控制面零中断平滑换代；最后在每台工作节点先执行 `kubectl drain` 驱逐业务负载、升级宿主机上的 `kubelet` 和 `kubectl` 软件包并重启 `systemd` 服务，再 `uncordon` 恢复调度。

另外需要注意的是，尽管 `kubeadm` 已经能替三节点以上控制面提供相当稳健的生产保障，但在设计节点容灾预算时你仍然需要替 Stacked etcd 算一笔硬账：三节点 Stacked 集群同时失去一台主机时，还剩两台健康成员维持 Raft 多数派，API Server 照常提供读写服务；可如果一次性坏掉两台机器，不仅少了两台 API Server，etcd 也会直接失去多数派而全集群冻结只读。在千节点级核心集群里将 `etcd` 剥离到带独立 NVMe 盘的 External 节点上，用 `wal-dir` 独占高吞吐写入通道隔离 `kube-apiserver` 日志与容器层磁盘毛刺，往往是比盲目堆叠控制节点更有价值的稳定性投入；而且万一遭遇极端机房事故导致全部主控节点损毁时，只要手头还握有历史 `etcdutl snapshot restore` 恢复出的数据目录和完整的 `/etc/kubernetes/pki/` 根证书备份，你仍然能在一台新主机上配合 `kubeadm init --ignore-preflight-errors=DirAvailable--var-lib-etcd` 参数原地重建出完整控制平面。

最后，在肯定 `kubeadm` 已经完全胜任生产级高可用集群自举与滚动升级的同时，我们也必须替它划清楚两条绝不能含糊的能力边界——明白 `kubeadm` 不做什么，和明白它能做什么同样重要。

**`kubeadm` 的定位是「集群自举最小公约数」：只接管从节点 OS 之上拉起并升级控制面与入网，故意不越界管理底层机器或上层插件。**

具体来说，以下五件事属于 `kubeadm` 明确的非目标（Non-goals），在生产环境中必须由基础设施团队或上层编排平台事先铺好：

- 机器供给与生命周期：它不会帮你去云厂商申请虚拟机、装裸金属操作系统、配置 PXE 装机或自动替换硬件故障主机；
- 宿主软件包与内核参数：`containerd`、`kubelet`、`kubeadm`、`kubectl` 的二进制安装、内核模块加载与 `sysctl` 参数调优必须在执行 `kubeadm` 前就位；
- 控制面入口负载均衡器：`--control-plane-endpoint` 背后的 HAProxy、Keepalived、云平台 NLB 或 `kube-vip` 需要独立规划部署；
- 网络、存储与可观测插件：除 CoreDNS 与可选的 `kube-proxy` 外，Cilium/Calico 等 CNI 网络插件、CSI 存储驱动、Ingress/Gateway 网关控制器均需在集群自举完成后按需部署；
- 跨集群与自动化弹性托管：单机敲 `kubeadm` 适合中小集群或基线验证，但在成百上千个集群或自动扩缩节点池场景下，业界标准架构是把 `kubeadm` 作为标准发动机嵌入到 Cluster API（CAPI 的 `KubeadmControlPlane` 与 `KubeadmBootstrapProvider`）或 Ansible/Terraform 自动化流水线底部，由上层声明式机器控制器去调用 `kubeadm` 完成每台新节点的零手工接入。

理清了这层分工，我们的集群自举之旅就真正走到了终点：此时控制面高可用组件已经稳稳地以 Static Pod 形态在节点上跑起来了，工作节点也已经拿着自己签发轮换的 mTLS 证书加入集群，CoreDNS 和 CNI 插件也已经把节点间网络铺平。

不过，当第一条来自用户的业务指令终于发往这座刚刚建好的集群、并沿着控制平面落到某一台工作节点的 `kubelet` 手上时，一个困扰着几乎所有初学者的核心疑问立刻接踵而至：既然宿主机上的 `containerd` 本来就能直接拉镜像起容器，为什么 `kubelet` 从不直接运行一个个孤立的业务容器，而偏偏要在外面再套一层由 `pause` 镜像撑起来的 `Pod` 呢？这个答案，正是我们在下一篇文章 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|03 为什么我们需要 Pod]] 中要彻底扒开的底层真相。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 集群在零号时刻是如何依靠 `kubeadm`、Static Pod 与 TLS Bootstrap 机制完成自举启动的完整原理。

回顾全篇主线，我们先从宿主机 Mount Namespace 的 `private` 挂载传播隔离出发，结合 Linux `/proc/<pid>/mountinfo` 传播分组、CSI 特权挂载前提与 Cgroups v2 `systemd` 托管实操，验证了为什么容器化的 `kubelet` 无法把卷挂载动作安全传回宿主机与业务容器，从而理解了 `kubeadm` 「宿主机 `systemd` 原生运行 `kubelet` + 容器运行其余全部组件」这一关键设计妥协；随后沿着现代 `v1beta4` 配置剖析了 `kubeadm init` 从 Preflight 预检、三座隔离 CA 证书树与 `check-expiration` 生命周期、`admin.conf` 与 `super-admin.conf` 权限分化，到把控制面写进 `/etc/kubernetes/manifests/` 交由 `kubelet` 直接用 Static Pod 拉起，并在 API Server 就绪后映射只读 Mirror Pod 及持久化 `kubeadm-config` 基线的完整破局闭环；紧接着拆解了 `kubeadm join` 如何依托 `cluster-info` ConfigMap 的 HMAC-SHA256 JWS 签名与 SPKI 根公钥指纹防住中间人攻击，再凭借权限极窄的 Bootstrap Token 四层 RBAC 约束和 CSR 自动审批控制器在本地私钥不离节点的前提下签发 mTLS 客户端证书，并通过软链接热轮换实现免人工续签与 `kubelet-serving` 安全边界隔离；最后我们修正了早期单点部署的历史印象，对比了现代 `kubeadm` 高可用形态下 Stacked etcd 与 External etcd 的故障域隔离、成员顺序加入、滚动升级与灾难重建序列，划清了 `kubeadm` 与底层节点供给工具的能力分工。在下一篇文章 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|03 为什么我们需要 Pod]] 中，我们将走进刚刚就绪的工作节点内部，拆解 `Pod` 与 `pause` 沙箱为什么才是云原生应用的真正最小调度基元。

## 参考资料

1. Kubernetes Official Documentation, *Creating a cluster with kubeadm* & *Customizing components with the kubeadm API*: https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/
2. Kubernetes Official Documentation, *Options for Highly Available Topology* & *Creating Highly Available Clusters with kubeadm*: https://kubernetes.io/docs/setup/production-environment/tools/kubeadm/ha-topology/
3. Kubernetes Official Documentation, *Authenticating with Bootstrap Tokens* & *TLS Bootstrapping*: https://kubernetes.io/docs/reference/access-authn-authz/kubelet-tls-bootstrapping/
4. Kubernetes Official Documentation, *kubeadm Configuration API (`kubeadm.k8s.io/v1beta4`)*: https://kubernetes.io/docs/reference/config-api/kubeadm-config.v1beta4/
5. Kubernetes Official Documentation, *PKI Certificates and Requirements* & *Certificate Management with kubeadm*: https://kubernetes.io/docs/tasks/administer-cluster/kubeadm/kubeadm-certs/
6. Kubernetes Official Documentation, *Create static Pods* & *Mount Propagation*: https://kubernetes.io/docs/tasks/configure-pod-container/static-pod/
7. Kubernetes Source Code, `cmd/kubeadm/app/phases/` & `pkg/kubelet/config/file.go`: https://github.com/kubernetes/kubernetes
