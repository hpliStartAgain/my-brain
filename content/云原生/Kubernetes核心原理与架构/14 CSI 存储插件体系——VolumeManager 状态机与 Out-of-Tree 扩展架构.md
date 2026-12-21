---
title: "14 CSI 存储插件体系——VolumeManager 状态机与 Out-of-Tree 扩展架构"
date: 2026-12-16
tags: [Kubernetes, 云原生, 存储引擎, 控制器模式, 运维]
keywords: [CSI, Out-of-Tree, VolumeManager, DesiredStateOfWorld, ActualStateOfWorld, AttachDetachController, external-provisioner, node-driver-registrar, fsGroupChangePolicy, OnRootMismatch]
aliases: [CSI存储插件体系, VolumeManager状态机, Kubernetes存储插件原理]
---

# 14 CSI 存储插件体系——VolumeManager 状态机与 Out-of-Tree 扩展架构

**摘要：**

理顺了 `PV`、`PVC`、`StorageClass` 以及「Attach 与 Mount 两阶段」生命周期之后，一个更底层的工程问题便浮出水面：Kubernetes 核心组件本身并不包含任何云厂商或 Ceph 的专有存储实现，那它究竟靠什么机制接入层出不穷的存储后端，又如何在高并发和节点重启场景下保证每一次挂载与卸载绝不乱套。本文沿着「In-Tree 与 FlexVolume 历史演进 → Out-of-Tree CSI 标准化协议 → Identity/Controller/Node 三组 gRPC 接口拆解 → Sidecar 协作网络与 Ceph RBD 落地路径 → VolumeManager 与 AttachDetachController 双状态机调谐 → fsGroup 权限风暴与生产边界」这条主线，为你彻底讲透 Kubernetes 现代存储扩展架构。文章先剖析为什么源码树内插件和宿主机命令行挂钩的 FlexVolume 必然被废弃，还原 `CSIMigration` 平滑过渡与 `Bidirectional` 挂载传播机制；随后逐一拆解 CSI 三组接口的请求字段、`AccessMode` 映射、gRPC 错误码语义与幂等契约，以及 `CSIDriver`、`CSINode` 对象的控制开关，结合控制面 Sidecar 容器（含卷健康状态监控与快照控制器）以及 `kubelet PluginManager` 注册机制讲清真实通信路径；接着深入 `DesiredStateOfWorld` 与 `ActualStateOfWorld` 双循环调谐状态机、`ReconstructVolumes` 冷启重建、孤儿目录清理与 `VerifyVolumesAreAttached` 对账以及防并发互斥锁，最后深度解析百万小文件挂载下 `fsGroup` 递归 `chown` 导致的启动超时及 `OnRootMismatch`、`seLinuxMount` 解法，并串联起完整的存储知识版图。

## 从 In-Tree、FlexVolume 到 CSI：存储扩展为什么必须走向树外标准化

今天我和你分享的主题是：Kubernetes 的 CSI（Container Storage Interface，容器存储接口）存储插件体系，以及深藏在 `kubelet` 内部的 `VolumeManager` 状态机是如何驱动这一整套树外扩展架构稳健运转的。

在上一篇 [[云原生/Kubernetes核心原理与架构/13 PV、PVC 与 StorageClass——存储解耦设计、两阶段处理与延迟拓扑绑定|PV、PVC 与 StorageClass]] 中，我们已经把持久化卷挂进 Pod 的两阶段流程拆了个底朝天：控制面负责把远程块设备 `Attach` 到工作节点上，而节点上的 `kubelet` 则负责把这块设备 `MountDevice` 到全局目录再 `SetUp` 绑定挂载进容器。

不过，当时我们刻意留下了一个悬念没有揭开：无论是向云平台发请求插拔云盘，还是在宿主机上把远端的 Ceph RBD 镜像映射成一块 `/dev/rbd0` 设备，这些满是各家存储厂商私有协议的底层动作，代码到底写在哪里呢？

要看清今天的 CSI 为什么非要长成现在这副模样，我们得先翻开 Kubernetes 过去十年存储扩展架构的三代演进史。

在 Kubernetes 诞生的最初几年里，平台采用的是最简单粗暴的 In-Tree（树内内置驱动）模式：无论是 AWS EBS、GCE PD、OpenStack Cinder、Ceph RBD 还是 GlusterFS，所有存储厂商的驱动代码全都直接写死在 `kubernetes/kubernetes` 主代码库的 `pkg/volume/` 目录下，跟着 `kube-controller-manager` 和 `kubelet` 一起编译进同一个核心二进制文件里。

用不了两年，这种把所有第三方驱动焊进操作系统内核的做法就暴露出了三大致命缺陷。

第一，发版节奏被主干代码死死锁住。哪怕某家存储厂商只是想修复一个微小的挂载参数错误，也必须向 Kubernetes 上游提交 PR、排队等待 SIG Storage 审阅合并，然后等上三四个月跟着整个集群大版本升级一起发版——对于需要快速迭代硬件和云 API 的存储厂商来说，这种节奏简直无法忍受。

第二，核心控制面与节点组件的稳定性被第三方代码绑架。把几十家存储供应商的 SDK 全塞进 `kubelet` 和 `kube-controller-manager`，不仅让核心二进制体积急剧膨胀，更可怕的是只要其中任何一家的驱动代码出现空指针崩溃或内存泄漏，整台节点上的 `kubelet` 甚至控制面主进程就会跟着当场崩溃。

第三，宿主机操作系统环境依赖冲突无解。以早年 In-Tree 的 Ceph RBD 插件为例，`kubelet` 二进制在宿主机上直接通过命令行去调用 `rbd` 工具，这就强迫运维必须在集群每一台工作节点的宿主机系统里提前装好版本匹配的 `ceph-common` 软件包；一旦不同业务需要升级客户端协议版本或者宿主机换了精简版容器操作系统，整个节点存储能力直接报废。

正是因为彻底看透了树内插件的无底洞，Kubernetes 社区先是在中期推出了一个叫作 FlexVolume 的过渡方案。

FlexVolume 的想法非常朴素：既然不让你们的代码编译进 `kubelet`，那我规定一套统一的命令行参数约定，在每台宿主机固定路径 `/usr/libexec/kubernetes/kubelet-plugins/volume/exec/<vendor>~<driver>/<driver>` 下放一个可执行脚本或二进制程序。每当需要挂载或卸载存储时，`kubelet` 就直接通过 `os/exec` 启动一个子进程去执行本地命令，通过标准输出里的 JSON 字符串拿回结果：

```bash
# kubelet 调度期调用 FlexVolume 宿主机可执行文件进行挂载的典型命令形态
$ /usr/libexec/kubernetes/kubelet-plugins/volume/exec/acme~cifs/cifs mount \
  /var/lib/kubelet/pods/7d8e9f01.../volumes/acme~cifs/data \
  '{"server":"10.16.8.20","share":"/export/vol1","kubernetes.io/fsType":"cifs"}'
{"status": "Success", "message": "Mounted /export/vol1"}
```

表面上看，上面这种命令行调用确实把驱动源码剥离出了 Kubernetes 主仓库，可一放到大规模集群里运维，它的短板瞬间暴露无遗：**FlexVolume 依然逼着管理员用传统宿主机工具往每台机器根文件系统铺依赖，根本无法通过 DaemonSet 容器化交付和滚动升级。** 而且 FlexVolume 的接口规范残缺不全，压根不支持动态建盘（`CreateVolume`）、卷快照和在线扩容，遇到参数复杂的并发卸载时，解析命令行输出的状态更是漏洞百出。

于是，Kubernetes、Mesos、Cloud Foundry 等几大容器编排社区联合存储厂商坐到了一张桌子上，共同制定了一套完全与编排平台解耦的工业标准——CSI（Container Storage Interface，容器存储接口），并开启了持续数年的树内驱动迁移清理工程。

为了让存量老集群里那些早已写死在静态 YAML 里的 `awsElasticBlockStore` 或 `rbd` 卷对象不用一夜之间推倒重来，社区在 v1.23 到 v1.27 期间专门推进了名为 CSIMigration 的平滑桥梁机制：当 `kube-controller-manager` 和 `kubelet` 收到一个老式树内卷请求时，内部的迁移垫片代码会自动在内存中将其即时翻译成等价的 CSI 参数并转交集群里的树外 CSI 插件执行，直到 v1.27 至 v1.31 期间，绝大部分遗留树内驱动的实现代码终于从 Kubernetes 主仓库里彻底清除干净。

CSI 在架构上只做了两件极其决绝却立竿见影的决定：

1. 用基于 Unix Domain Socket 的 gRPC 二进制强类型接口，彻底取代了脆弱的 CLI 子进程调用与源码硬耦合；
2. 全面转向 Out-of-Tree（树外容器化部署），存储厂商不需要动 Kubernetes 的一行源码，只需要把自己的驱动打包成普通容器镜像，通过标准 `Deployment` 和 `DaemonSet` 跑在集群里即可，连同 `rbd` 工具和客户端库也一并封装在驱动容器镜像自己的 rootfs 里，彻底告别污染宿主机环境。

顺便回答一个我们在 [[云原生/Kubernetes核心原理与架构/02 集群是怎么自举起来的——kubeadm、Static Pod 与 TLS Bootstrap 机制|集群是怎么自举起来的]] 中已经提过一遍、但此刻在存储语境下格外关键的细节：既然 CSI 节点插件自己也跑在一个普通的 Pod 容器里，那它在容器内部执行的 `mount` 动作怎么能让宿主机和业务容器看到呢？

答案恰恰在于 Linux 内核挂载传播属性与容器配置之间的双向配合：宿主机上的 `kubelet` 提前把 `/var/lib/kubelet` 根目录的挂载传播设为 `rshared`（共享传播），而 CSI Node DaemonSet 的容器则显式声明 `securityContext.privileged: true` 并在挂载 `/var/lib/kubelet` 时开启 `mountPropagation: Bidirectional`。

为什么非得配成 `Bidirectional` 不可呢？因为默认容器里的 Mount Namespace 是 `rprivate`（私有隔离）或者单向只读的 `HostToContainer`（只能宿主机往容器里传挂载事件），如果 `csi-rbdplugin` 容器在自己独立的命名空间里执行完 `mount /dev/rbd0 /var/lib/kubelet/plugins/.../globalmount` 却没有双向传播，宿主机和随后启动的业务 Pod 看进去永远是一片空目录；只有配齐了 `Bidirectional`，插件容器里新出现的每一条磁盘挂载事件才会立刻穿透回宿主机根 Mount Namespace，从而让同节点上的业务 Pod 顺利接上磁盘。

为了让你直观对比这三代存储扩展架构在代码归属、部署方式与能力边界上的断代跃迁，我整理了一张核心对照表，并把它们在节点上的调用差异画在了下面的图里：

| 对比维度 | In-Tree（树内驱动） | FlexVolume（CLI 过渡方案） | CSI（现代树外标准） |
| :--- | :--- | :--- | :--- |
| 驱动代码位置 | 编入 `kubelet` 与控制面主仓库 | 独立二进制或 Shell 脚本 | 独立仓库，容器化镜像交付 |
| 集群部署方式 | 绑定 K8s 发版升级，无法独立发布 | 需 SSH/Ansible 铺到每台宿主机 | 标准 `Deployment` + `DaemonSet` |
| 与 K8s 通信协议 | 内部 Go 函数直接调用 | `os/exec` 命令行子进程 + JSON | gRPC over Unix Domain Socket |
| 宿主机依赖污染 | 极高（依赖宿主机装 `ceph-common` 等） | 极高（脚本依赖宿主机运行时环境） | 无（依赖全部打入驱动镜像内部） |
| 动态建盘/快照/扩容 | 零散实现，逐步被彻底移除 | 原生不支持动态建盘与快照 | 规范全覆盖（供应/附着/快照/扩容/监控） |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph E1["第一代：In-Tree 树内内置"]
        K1["kubelet / controller-manager<br/>直接编译 AWS/Ceph/NFS 源码"] -->|"依赖宿主机二进制"| D1["宿主机 OS 与存储库"]
    end

    subgraph E2["第二代：FlexVolume CLI 钩子"]
        K2["kubelet"] -->|"os/exec 本地子进程"| S2["/usr/libexec/.../driver<br/>宿主机预装脚本"]
    end

    subgraph E3["第三代：Out-of-Tree CSI"]
        K3["kubelet & CSI Sidecar"] -->|"gRPC / csi.sock"| P3["CSI 插件容器 Pod<br/>(Deployment + DaemonSet)<br/>mountPropagation: Bidirectional"]
    end

    classDef old fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef now fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class K1,D1 old
    class K2,S2 mid
    class K3,P3 now
```

图 1 Kubernetes 存储插件从 In-Tree、FlexVolume 到 Out-of-Tree CSI 的三代架构演进

从上图中不难看出，**CSI 规范的本质是把第三方存储系统的复杂性彻底「装进了集装箱」**，让存储插件第一次享受到了与普通云原生应用完全同等的调度、自愈、版本灰度与隔离红利。

## 拆解 CSI 三组核心 gRPC 接口：Identity、Controller 与 Node

确定了用容器跑插件、用 Unix Domain Socket 走 gRPC 通信之后，接下来最核心的问题就是：CSI 协议里究竟定义了哪几组接口，它们又是如何与「Attach 与 Mount 两阶段」一一咬合上的？

翻开 CNCF CSI 规范的 `csi.proto` 协议定义文件，你会发现整套规范克制而又极其清晰，总共只划分了三组 gRPC 服务：`Identity`（身份与能力发现）、`Controller`（控制面全局操作）以及 `Node`（节点本地挂载操作）。

```protobuf
// 1. Identity 服务：控制面和节点侧都必须实现，用于身份识别与探活
service Identity {
  rpc GetPluginInfo(GetPluginInfoRequest) returns (GetPluginInfoResponse);
  rpc GetPluginCapabilities(GetPluginCapabilitiesRequest) returns (GetPluginCapabilitiesResponse);
  rpc Probe(ProbeRequest) returns (ProbeResponse);
}

// 2. Controller 服务：集中运行在集群控制面，负责与云 API 或存储集群管控面交互
service Controller {
  rpc CreateVolume(CreateVolumeRequest) returns (CreateVolumeResponse);
  rpc DeleteVolume(DeleteVolumeRequest) returns (DeleteVolumeResponse);
  rpc ControllerPublishVolume(ControllerPublishVolumeRequest) returns (ControllerPublishVolumeResponse);
  rpc ControllerUnpublishVolume(ControllerUnpublishVolumeRequest) returns (ControllerUnpublishVolumeResponse);
  rpc ValidateVolumeCapabilities(ValidateVolumeCapabilitiesRequest) returns (ValidateVolumeCapabilitiesResponse);
  rpc GetCapacity(GetCapacityRequest) returns (GetCapacityResponse);
  rpc CreateSnapshot(CreateSnapshotRequest) returns (CreateSnapshotResponse);
  rpc DeleteSnapshot(DeleteSnapshotRequest) returns (DeleteSnapshotResponse);
  rpc ControllerExpandVolume(ControllerExpandVolumeRequest) returns (ControllerExpandVolumeResponse);
}

// 3. Node 服务：必须通过 DaemonSet 运行在每台工作节点上，直接操作本地块设备与 Mount Namespace
service Node {
  rpc NodeStageVolume(NodeStageVolumeRequest) returns (NodeStageVolumeResponse);
  rpc NodeUnstageVolume(NodeUnstageVolumeRequest) returns (NodeUnstageVolumeResponse);
  rpc NodePublishVolume(NodePublishVolumeRequest) returns (NodePublishVolumeResponse);
  rpc NodeUnpublishVolume(NodeUnpublishVolumeRequest) returns (NodeUnpublishVolumeResponse);
  rpc NodeGetVolumeStats(NodeGetVolumeStatsRequest) returns (NodeGetVolumeStatsResponse);
  rpc NodeExpandVolume(NodeExpandVolumeRequest) returns (NodeExpandVolumeResponse);
  rpc NodeGetCapabilities(NodeGetCapabilitiesRequest) returns (NodeGetCapabilitiesResponse);
  rpc NodeGetInfo(NodeGetInfoRequest) returns (NodeGetInfoResponse);
}
```

把目光停在上面三组 gRPC 方法清单上，我们顺着从集群到单机的控制流，逐组把每一个接口的真实分工与请求结构拆开来看。

第一组 `Identity` 接口就像插件的「身份证与体检表」。所有 CSI 插件实例无论跑在控制面还是节点上，都必须响应 `GetPluginInfo` 报出自己的唯一驱动名（例如 `rbd.csi.ceph.com`）和版本号；响应 `GetPluginCapabilities` 声明自己究竟支不支持 `CONTROLLER_SERVICE`、支不支持 `VOLUME_ACCESSIBILITY_CONSTRAINTS`（也就是前文讲过的可用区与节点拓扑约束能力）以及在线扩容；而 `Probe` 则充当标准健康检查探针，当驱动内部还没连上 Ceph Monitor 或云 API 时可以直接返回 `Ready: false` 告知上层稍候。

第二组 `Controller` 接口则完全对应集群全局和云底座管控面的动作，它通常以多副本 `Deployment`（配合选主只让一个 Leader 干活）的形式运行在集群任意节点上，不需要接触业务 Pod 所在的宿主机文件系统：

- `CreateVolume` 与 `DeleteVolume` 负责按 PVC 的容量、访问模式和 `StorageClass` 参数在存储池里真实创建或销毁一块盘。调用 `CreateVolumeRequest` 时，请求体里携带 `name`（如 `pvc-<uid>`）、`capacity_range`、`volume_capabilities`（区分 `MountVolume` 还是 `BlockVolume`）以及来自 SC 的 `parameters`；特别在 `WaitForFirstConsumer` 模式下，参数里还会精准带上 `accessibility_requirements`（指定目标节点所在的 `az-c` 拓扑要求）。更重要的是，`CreateVolume` 必须严格保证幂等性——如果创建中途网络超时重试，携带相同的 `name` 参数必须返回之前已经建好的同一块盘和它的唯一 `volume_id`，绝不能每次重试都在云账号里多建一块重复账单盘。
- `ControllerPublishVolume` 与 `ControllerUnpublishVolume` 就是上一篇讲过的第一阶段 Attach 与 Detach。存储插件在这里接收 `volume_id`、`node_id` 与读写能力声明，调用云厂商或虚拟化底座 API 把远程块设备插到目标宿主机总线上（或者卸掉），并在返回值里附带 `publish_context` 键值字典（比如传递底层设备序列号 `/dev/disk/by-id/...` 或目标 LUN 号，供后续节点侧精确认盘）。
- `GetCapacity`、`CreateSnapshot`/`DeleteSnapshot` 与 `ControllerExpandVolume` 则分别支撑 `CSIStorageCapacity` 余量上报、卷快照生命周期以及块设备物理层扩容。

第三组 `Node` 接口则是完全扎根在每一台工作节点本机内核上的动作，因此必须通过 `DaemonSet` 部署到每台运行工作负载的节点：

- `NodeGetInfo` 与 `NodeGetCapabilities`：在插件注册启动时向 `kubelet` 汇报这台节点在存储后端眼里的身份 ID（`node_id`，与刚才 `ControllerPublishVolume` 认领的节点标识必须严丝合缝）、节点上的最高可挂载盘数上限（`max_volumes_per_node`），以及这台机器所处的真实拓扑标签（`accessible_topology`）。
- `NodeStageVolume` 与 `NodeUnstageVolume`：完美对应上一篇讲过的 Mount 第一小步（全局设备挂载）。每块盘在同一台宿主机上只会被 `NodeStageVolume` 调用一次：插件接收控制面附着过来的 `publish_context`（或自己执行 `rbd map` 映射出 `/dev/rbd0`），先检测文件系统、按需运行 `mkfs` 格式化或 `fsck`，再挂载到 `kubelet` 传入的节点全局暂存路径 `staging_target_path`（`/var/lib/kubelet/plugins/kubernetes.io/csi/.../globalmount`）。需要明确的是 `volume_capability` 里的访问模式映射：Kubernetes 的 `ReadWriteOnce` 在早期 CSI 规范里映射为 `SINGLE_NODE_WRITER`，而为了精确表达前文介绍的 `ReadWriteOncePod` 单 Pod 排他语义，CSI v1.5 专门新增了更严格的 `SINGLE_NODE_SINGLE_WRITER` 枚举值。此外在启用了原生权限委派的现代集群里，`NodeStageVolumeRequest` 里的 `volume_capability.mount.volume_mount_group` 还能直接把 Pod 的 `fsGroup` 传给插件在挂载时刻应用。而当整台节点再也没有任何 Pod 使用该卷时，`NodeUnstageVolume` 负责刷脏页卸载 `globalmount` 并回收本地设备映射。
- `NodePublishVolume` 与 `NodeUnpublishVolume`：完美对应 Mount 第二小步（Pod 级绑定挂载）。对于每个挂载该卷的 Pod，`kubelet` 都会单独调一次 `NodePublishVolume`，由插件通过 `mount --bind` 把刚才准备好的 `staging_target_path` 映射进 Pod 专属的 `target_path` 目录，并按需应用 `readonly` 与 `mount_flags` 挂载选项。如果该卷声明为 `volumeMode: Block`，那么 `NodeStageVolume` 可以跳过格式化或仅作本地设备映射，紧接着 `NodePublishVolume` 会通过 `mknod` 或单设备绑定挂载直接把块设备节点放进容器内的 `target_path`；而如果是像 Secrets Store CSI Driver 那样不跑 Attach 也不跑 Stage 的临时投影卷，`kubelet` 甚至会直接跳到 `NodePublishVolume` 挂载 `tmpfs`。Pod 退出时则由 `NodeUnpublishVolume` 撤销这一层绑定。
- `NodeExpandVolume` 与 `NodeGetVolumeStats`：前者负责在设备扩完之后调用 `resize2fs`/`xfs_growfs` 拉大文件系统，后者则定期采集挂载点容量和 inode 使用率，直接喂给 `kubelet` 暴露出常用的 `kubelet_volume_stats_available_bytes` 等 Prometheus 监控指标。

我把三组 CSI 核心接口如何分别对接控制面存储 API、节点全局 `staging_target_path` 与 Pod 专属 `target_path` 的关系画成了下面这张全景分层图：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph CTRL_PLANE["Controller 服务（Deployment，持云/存储管理凭证）"]
        ID1["Identity<br/>GetPluginInfo / Capabilities / Probe"]
        CV["CreateVolume / DeleteVolume<br/>幂等创建与删除底层卷"]
        CP["ControllerPublish / Unpublish<br/>Attach 块盘到指定 node_id"]
        CE["ControllerExpand / CreateSnapshot<br/>物理扩容与块层快照"]
    end

    subgraph NODE_PLANE["Node 服务（DaemonSet，跑在每台工作节点）"]
        NI["NodeGetInfo<br/>上报 node_id / max_volumes / 拓扑"]
        NS["NodeStageVolume / Unstage<br/>每盘每节点一次：mkfs + 挂 globalmount"]
        NP["NodePublish / Unpublish<br/>每 Pod 一次：bind mount 到 Pod 目录"]
        NE["NodeExpandVolume & GetVolumeStats<br/>在线扩文件系统与采集使用率"]
    end

    BACKEND[("外部存储底座<br/>云盘 / Ceph RBD / SAN")] <-->|"管控面 API"| CV
    BACKEND <-->|"插拔设备 / LUN"| CP
    BACKEND <-->|"映射块设备 /dev/nvme1n1"| NS
    NS -->|"准备全局暂存目录"| NP
    NP -->|"提供给容器运行时挂载"| POD["Pod 容器挂载点<br/>/var/lib/mysql"]

    classDef ctrl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef node fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef store fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class ID1,CV,CP,CE ctrl
    class NI,NS,NP,NE node
    class BACKEND store
    class POD ok
```

图 2 CSI 三组核心 gRPC 接口在控制面与节点侧的职责切分及目录递进流向

从上图中不难看出 CSI 规范在分层设计上的精准之处：**控制面插件与节点插件在物理部署和权限边界上实现了彻底隔离**——Controller 拿着云端控制密钥跑在安全域里，绝不关心节点上的文件系统格式；Node 拿着宿主机特权跑在每台机器上，绝不碰整个存储集群的全局造盘权限。

为了把驱动程序自己声明的一些固有特性告诉 Kubernetes 控制面和节点 `kubelet`，CSI 生态还配套引入了两个至关重要的 Kubernetes 内置 API 对象：`CSIDriver` 与 `CSINode`。

下面是一段典型的 `CSIDriver` 和 `CSINode` 对象查询输出，里面几乎每一行都是日常排障时最值钱的控制开关：

```yaml
apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: ebs.csi.aws.com
spec:
  attachRequired: true
  podInfoOnMount: false
  volumeLifecycleModes: ["Persistent"]
  fsGroupPolicy: File
  seLinuxMount: true
---
apiVersion: storage.k8s.io/v1
kind: CSINode
metadata:
  name: node-05
spec:
  drivers:
  - name: ebs.csi.aws.com
    nodeID: i-0a1b2c3d4e5f67890
    topologyKeys: ["topology.ebs.csi.aws.com/zone"]
    allocatable:
      count: 25
```

把目光停在上面两段对象定义上。在 `CSIDriver` 里，`attachRequired: true` 告诉 `AttachDetachController` 必须先跑第一阶段 Attach，而换成 `nfs.csi.k8s.io` 时这里就是 `false`；`podInfoOnMount: true` 则让 `kubelet` 在调用 `NodePublishVolume` 时自动把 Pod 的名称、Namespace 和 ServiceAccount 信息塞进 `volume_context` 里（像 Secrets Store CSI Driver 这种需要知道「到底是谁在挂卷」以换取凭证的插件就高度依赖这个开关）。

同样值得留意的还有 `volumeLifecycleModes` 字段：除了常规的持久化 `Persistent` 模式之外，如果一个驱动声明支持 `Ephemeral`（例如某些本地临时 NVMe 分配器或者注入凭据卷的 CSI 插件），你就可以在 Pod 的 `spec.volumes[*].csi` 里不建 PVC 直接以内联方式使用临时 CSI 卷，随 Pod 诞生而 `NodePublishVolume`、随 Pod 消亡而销毁，其写法如下所示：

```yaml
volumes:
- name: vault-secrets
  csi:
    driver: secrets-store.csi.k8s.io
    readOnly: true
    volumeAttributes:
      secretProviderClass: "vault-db-provider"
```

在上面这种 `Ephemeral` 内联模式下，因为根本没有 `PV` 和 `PVC` 对象参与，控制面里的 `external-provisioner` 和 `AttachDetachController` 全程袖手旁观，由节点上的 `kubelet` 直接拿着 `volumeAttributes` 和（若开了 `podInfoOnMount` 则一并带上的）Pod 身份信息调起 `NodePublishVolume` 当场生成或挂载数据；一旦 Pod 终止销毁，`kubelet` 紧接着调起 `NodeUnpublishVolume` 把整段临时空间抹除干净。而在 `CSINode` 里，每台工作节点登记了各自真实的云实例 ID、`topologyKeys` 拓扑键名，以及关键的 `allocatable.count: 25`——一旦调度器发现某台节点已经挂载了 25 块盘，就会在调度阶段直接淘汰这台节点，防止 Pod 落上去再死在 `Attach` 超限报错上。

另外，在研读或编写 CSI 驱动时，必须先吃透规范对 gRPC 错误码语义的严格约定，因为 Sidecar 与 `kubelet` 完全依赖标准 gRPC 状态码来决定是立刻报错还是退避重试：

- `Aborted`：代表同一个 `volume_id` 上当前正有另一条操作尚未执行完毕（例如刚刚在创建或正在扩展），调用方收到后会保留队列位置并按指数退避自动重试，而不会把一次瞬时并发冲突误判成永久失败。
- `DeadlineExceeded` 或 `Unavailable`：通常意味着底层存储接口耗时过长或短暂失联，控制面或节点执行器同样会退避重试；不过正如后文会拆到的超时配置陷阱，一旦超时值设得比存储后端真实耗时还短，就极易诱发重复建盘。
- `FailedPrecondition`：表示前置状态不满足（例如卷正被别的节点独占挂载触发了 `Multi-Attach`，或目标块设备并非合法状态），提醒运维人员直接介入排障。
- `NotFound`：在执行 `DeleteVolume`、`ControllerUnpublishVolume`、`NodeUnstageVolume` 与 `NodeUnpublishVolume` 这些清理卸载接口时，如果底层对象或挂载点早就已经不存在了，规范严禁插件把 `NotFound` 当成异常往外抛——插件必须优雅地返回 `OK`，否则控制器永远摘不掉保护锁或清理不完状态账本。

## Sidecar 协作网：Kubernetes 如何与外部 CSI 驱动对话

看懂了 `csi.proto` 里的三组接口之后，一个非常现实的架构疑问紧接着就会浮出来：

CSI 的设计目标是跨平台通用的工业标准，这意味着一份标准的 CSI 驱动代码（哪怕是给 Kubernetes 用的 Ceph CSI 或 EBS CSI）在协议层面根本不认识什么是 `PVC`、什么是 `PV`、什么是 `StorageClass`，也不知道 Kubernetes 的 `List-Watch` 和 `VolumeAttachment` 长什么样；反过来，`kube-controller-manager` 里也没写任何调用第三方 gRPC 的逻辑。既然两边说着完全不同的语言，它们究竟是如何凑到一张桌子上完成一次建盘和挂载的呢？

Kubernetes 给出的架构解法极富巧思：**由官方维护一套标准 CSI Sidecar 容器，专门把 API 对象状态翻译成 CSI gRPC 请求交给厂商插件容器执行。**

这套被称为「官方 Sidecar + 第三方驱动主容器」的组合拳，彻底把存储厂商从编写繁琐的 Kubernetes Informer、工作队列、选主租约、退避重试和 Finalizer 清理逻辑里解放了出来——厂商只需要老老实实写好自己的 gRPC 业务逻辑，其余所有跟 API Server 打交道的脏活累活全由 Kubernetes 官方 Sidecar 容器包办。

具体来说，这套协作网络清晰地分成控制面 Pod 和节点 DaemonSet Pod 两大阵营，每一个成员各司其职。

在控制面 `Deployment`（通常是两到三副本做主备高可用）的同一个 Pod 内部，往往共同运行着四到五个紧密配合的容器，它们通过挂载同一个 `emptyDir` 共享本地套接字文件 `/var/lib/csi/sockets/pluginproxy/csi.sock`：

1. `external-provisioner`：通过 Watch 盯紧带有所属驱动注解的 `PVC` 以及 `StorageClass` 和 `selected-node` 注解，争抢到 `coordination.k8s.io/v1 Lease` 选主权后，调用插件容器的 `CreateVolume` / `DeleteVolume`，并负责把生成的 `PV` 和 `CSIStorageCapacity` 写回 API Server，同时给动态供给出的 `PV` 挂上防漏删保护锁。若在启动参数里加上 `--extra-create-metadata`，它还会把 PVC 的名称和 Namespace 作为 `csi.storage.k8s.io/pvc/name` 参数自动传给存储后端，方便存储阵列按业务打标签计费。
2. `external-attacher`：专门盯着 `AttachDetachController` 创建出来的 `VolumeAttachment` 对象，一旦发现目标盘还没附着到对应节点，就通过本地 socket 调用 `ControllerPublishVolume` / `ControllerUnpublishVolume`，并在执行完成后更新 `VolumeAttachment.status.attached` 字段。
3. `external-resizer`：Watch 集群里 `PVC.spec.resources.requests.storage` 大于 `status.capacity` 的变更请求，调用 `ControllerExpandVolume` 把底层物理盘放大，并视能力位在需要节点扩容时为 PVC 补上 `FileSystemResizePending` 条件。
4. `external-snapshotter`：由运行在控制面的 `snapshot-controller` 与随插件部署的 `csi-snapshotter` 两部分共同组成，持续 Watch `VolumeSnapshot`、`VolumeSnapshotClass` 与 `VolumeSnapshotContent` 对象，并调用插件的 `CreateSnapshot` / `DeleteSnapshot` 与云存储快照接口交互，同时管理独立保护锁确保快照被 PVC 引用恢复期间绝不会被误删。
5. `livenessprobe` 与 `external-health-monitor`：前者定期调用 `Identity.Probe`，把 gRPC 健康状态转化成 HTTP `/healthz` 端点供 kubelet 探活重启僵死的驱动进程；后者则通过控制面 `ListVolumes` 或节点侧 `NodeGetVolumeStats` 查询底层卷的真实异常状态（比如底层云盘离线降级、RAID 阵列告警或 Ceph 集群只读锁定），一旦发现异常就在对应的 `PVC` 或 `Pod` 上写入明确的警告 Event，让存储故障不用等到应用写入报错就能提前浮上监控面板。

为了让你直观看到这些控制面容器是如何在同一个 Pod 里共享 `csi.sock` 运转的，下面摘录一段生产级 CSI Controller `Deployment` 的核心片段：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: csi-rbdplugin-provisioner, namespace: kube-system }
spec:
  replicas: 2
  template:
    spec:
      containers:
      - name: csi-provisioner
        image: registry.k8s.io/sig-storage/csi-provisioner:v5.1.0
        args: ["--csi-address=/csi/csi.sock", "--leader-election=true", "--enable-capacity=true", "--extra-create-metadata"]
        volumeMounts: [{ name: socket-dir, mountPath: /csi }]
      - name: csi-attacher
        image: registry.k8s.io/sig-storage/csi-attacher:v4.7.0
        args: ["--csi-address=/csi/csi.sock", "--leader-election=true"]
        volumeMounts: [{ name: socket-dir, mountPath: /csi }]
      - name: csi-resizer
        image: registry.k8s.io/sig-storage/csi-resizer:v1.12.0
        args: ["--csi-address=/csi/csi.sock", "--leader-election=true"]
        volumeMounts: [{ name: socket-dir, mountPath: /csi }]
      - name: csi-rbdplugin
        image: quay.io/cephcsi/cephcsi:v3.12.0
        args: ["--type=rbd", "--controllerserver=true", "--endpoint=unix:///csi/csi.sock"]
        volumeMounts: [{ name: socket-dir, mountPath: /csi }]
      volumes:
      - name: socket-dir
        emptyDir: {}
```

把目光停在上面那四个容器共同挂载的 `emptyDir` 卷 `socket-dir` 上：三只官方 Sidecar 不需要认识 Ceph 的任何一行代码，只负责盯着 Kubernetes API Server 的变化并把请求塞进 `/csi/csi.sock`；而 `csi-rbdplugin` 也不需要操心 Kubernetes 的 Lease 选主和 Watch 重连，专心监听本地套接字并把请求翻译成 Ceph RADOS 接口调用即可。

而在集群每一台工作节点的 `DaemonSet` Pod 内部，却并没有 `external-mounter` 这种东西，因为**节点侧的挂载是由 `kubelet` 直接通过 Unix Domain Socket 调用 CSI `Node` gRPC 接口完成的**。那么节点上唯一的官方 Sidecar `node-driver-registrar` 究竟干了什么呢？

答案就藏在 `kubelet` 的插件发现与注册机制里。当节点上的 CSI DaemonSet 拉起时，里头的 `node-driver-registrar` 会先通过 Pod 内共享的 `csi.sock` 调用驱动的 `Identity.GetPluginInfo` 与 `Node.NodeGetInfo` 拿到驱动名和节点信息，随后自己在宿主机的注册目录 `/var/lib/kubelet/plugins_registry/` 下创建一个 `<driver>-reg.sock` 注册监听套接字。

与此同时，`kubelet` 内部内置的 `PluginManager` 正用 `fsnotify` 文件系统事件死死盯着 `/var/lib/kubelet/plugins_registry/` 目录：一旦检测到新套接字出现，`kubelet` 就会主动连上去完成两次双向握手（调用 `Registration.GetInfo` 确认插件类型是 `CSIPlugin` 且拿到真实服务套接字路径，再调用 `NotifyRegistrationStatus` 通知注册结果），随后把驱动真实服务套接字 `/var/lib/kubelet/plugins/<driver>/csi.sock` 登记进内存客户端映射表，并立刻通过该套接字调用 `Node.NodeGetInfo` 拿到 `nodeID`、`accessible_topology` 和 `max_volumes_per_node` 写进 API Server 的 `CSINode` 对象里。

在实际集群巡检和排查 CSI 插件问题时，很多新手一看到 Pod 挂不上盘就只顾着看业务 Pod 的事件日志，其实 CSI 架构把控制面与节点侧拆开之后，我们的排障命令也必须对应分成两半来看：

```bash
# 1. 核对注册成功的驱动与节点挂载容量上限
$ kubectl get csidriver,csinode

# 2. 控制面创建/附着卡住时，必须分容器查看 Sidecar 与驱动主容器日志
$ kubectl -n kube-system get lease | grep csi
$ kubectl -n kube-system logs deploy/csi-rbdplugin-provisioner -c csi-provisioner
$ kubectl -n kube-system logs deploy/csi-rbdplugin-provisioner -c csi-rbdplugin

# 3. 节点侧挂载失败时，定位目标 Pod 所在节点上的 DaemonSet Pod 日志
$ kubectl -n kube-system logs ds/csi-rbdplugin --field-selector spec.nodeName=node-05 -c csi-rbdplugin
```

把目光停在上面这组排障命令里：如果 `kubectl get csinode` 里根本找不到对应驱动条目，说明 `node-driver-registrar` 注册握手就已经失败了；如果 `external-provisioner` 没动静，去查 `kubectl -n kube-system get lease` 往往能发现上一任 Leader Pod 异常卡死导致租约迟迟未释放；而把 Sidecar 日志（`-c csi-provisioner`）与厂商插件日志（`-c csi-rbdplugin`）分开对照，则能瞬间看清到底是 Kubernetes API 翻译层拒绝了请求，还是底层存储调用报出了错误码。

顺带提一个极其隐蔽却真实的生产参数陷阱：CSI gRPC 请求的超时时间配置。许多团队给 `csi-provisioner` 或 `csi-attacher` 配了一个极短的 `--timeout=10s` 参数，可云厂商创建或挂载云盘的 API 碰上并发高峰往往需要 15 到 25 秒才返回；结果 Sidecar 在第 10 秒单方面按 `DeadlineExceeded` 取消了 gRPC 连接并退避重发一次请求，而云端后台其实在第 18 秒刚刚把第一次请求建出来的盘落库成功。如果驱动的幂等键缓存或者超时回收做得不够严谨，这种「客户端超时短于云 API 真实耗时」的错配就会在集群里批量制造出无人认领的孤儿磁盘，因此在生产环境里通常建议把 Sidecar 的 `--timeout` 设为 `60s` 以上。

同样地，如果你在排查节点挂载时遇到「CSI 插件日志里明明打印 `mount succeeded`，可业务容器进到目录里一看却是空的」的灵异现象，九成是节点上的挂载传播属性没有配成 `shared`。直接在节点上敲一行命令就能把真相照出来：

```bash
$ findmnt -o TARGET,PROPAGATION /var/lib/kubelet
TARGET           PROPAGATION
/var/lib/kubelet shared
```

如果上面输出显示的不是 `shared` 而是 `private`（常见于某些极简定制版系统服务脚本漏加了 `mount --make-rshared` 预处理），或者你的 CSI DaemonSet YAML 里漏写了 `mountPropagation: Bidirectional`，那么插件容器里挂载出来的一切文件都会死死困在插件自己的 Mount Namespace 里面，永远传不到业务容器手中。

实际部署时，如果某个节点上把 `driver-registrar` 的 `--kubelet-registration-path` 参数错写成了容器内部路径 `/csi/csi.sock` 而非宿主机真实路径 `/var/lib/kubelet/plugins/rbd.csi.ceph.com/csi.sock`，`kubelet` 就会在日志里持续报出 `connect: no such file or directory`，整台节点的 CSI 驱动注册直接卡死；不仅如此，每当 CSI Node DaemonSet 容器因为镜像升级或异常 OOM 被原地重启时，`node-driver-registrar` 会重新向 `/var/lib/kubelet/plugins_registry/` 写入并触达一次注册事件，确保 `kubelet` 手里握着的 gRPC 连接永远指向最新的本地服务套接字，而正在运行中的业务容器挂载点则因为早就落在宿主机内核挂载树上而不受驱动 Pod 短暂重启的影响。

下面我把 `ceph-csi` Node DaemonSet 的关键挂载与容器布局展示出来，让你一眼看清 `csi.sock`、`plugins_registry` 和 `Bidirectional` 挂载传播是怎么在 YAML 里落地的：

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata: { name: csi-rbdplugin, namespace: kube-system }
spec:
  template:
    spec:
      hostNetwork: true
      containers:
      - name: driver-registrar
        image: registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.12.0
        args: ["--csi-address=/csi/csi.sock", "--kubelet-registration-path=/var/lib/kubelet/plugins/rbd.csi.ceph.com/csi.sock"]
        volumeMounts:
        - { name: socket-dir, mountPath: /csi }
        - { name: registration-dir, mountPath: /registration }
      - name: csi-rbdplugin
        image: quay.io/cephcsi/cephcsi:v3.12.0
        securityContext: { privileged: true }
        args: ["--type=rbd", "--nodeserver=true", "--endpoint=unix:///csi/csi.sock", "--nodeid=$(NODE_ID)"]
        volumeMounts:
        - { name: socket-dir, mountPath: /csi }
        - { name: plugin-dir, mountPath: /var/lib/kubelet/plugins, mountPropagation: Bidirectional }
        - { name: pods-mount-dir, mountPath: /var/lib/kubelet/pods, mountPropagation: Bidirectional }
        - { name: host-dev, mountPath: /dev }
      volumes:
      - { name: socket-dir, hostPath: { path: /var/lib/kubelet/plugins/rbd.csi.ceph.com, type: DirectoryOrCreate } }
      - { name: registration-dir, hostPath: { path: /var/lib/kubelet/plugins_registry, type: Directory } }
      - { name: plugin-dir, hostPath: { path: /var/lib/kubelet/plugins, type: Directory } }
      - { name: pods-mount-dir, hostPath: { path: /var/lib/kubelet/pods, type: Directory } }
      - { name: host-dev, hostPath: { path: /dev } }
```

读懂上面这段 DaemonSet 配置时，只需要盯紧两处设计：第一，`driver-registrar` 与 `csi-rbdplugin` 共用 `socket-dir`（映射到宿主机 `/var/lib/kubelet/plugins/rbd.csi.ceph.com`），注册器借 `registration-dir` 让 `kubelet` 发现驱动后，后续所有挂载调用全由 `kubelet` 直连 `csi.sock` 完成；第二，`csi-rbdplugin` 必须拿到 `privileged: true`、宿主机 `/dev` 目录以及指向 `/var/lib/kubelet/pods` 和 `plugins` 的 `Bidirectional` 传播，否则插件容器执行 `rbd map` 与 `mount` 后宿主机和业务容器全都看不见挂载点。

为了把控制面 Sidecar 阵营、节点插件注册机制以及后台真实存储（这里以大家在生产环境接触最多的 Ceph RBD 为例）串成一条完整的立体通信图，我把全套协作关系画在了下面：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    API["kube-apiserver<br/>PVC / PV / VolumeAttachment / CSINode"]

    subgraph CTRL_POD["CSI Controller Pod（Deployment + Lease 选主）"]
        EP["external-provisioner"]
        EA["external-attacher"]
        ER["external-resizer"]
        ES["external-snapshotter"]
        CSI_C["CSI Controller 插件<br/>（如 ceph-csi controller）"]
        EP & EA & ER & ES -->|"gRPC csi.sock"| CSI_C
    end

    subgraph NODE_POD["工作节点 CSI Node Pod（DaemonSet）"]
        REG["node-driver-registrar<br/>写 plugins_registry 注册套接字"]
        CSI_N["CSI Node 插件<br/>（privileged + Bidirectional）"]
    end

    KL["宿主机 kubelet<br/>PluginManager + VolumeManager"]
    CEPH[("Ceph 分布式存储集群<br/>RADOS Pool / RBD 4MB 对象")]

    API <-->|"List-Watch 翻译 API"| EP & EA & ER & ES
    KL <-->|"1. fsnotify 发现并注册"| REG
    KL -->|"2. 直连 gRPC NodeStage/Publish"| CSI_N
    CSI_C -->|"CreateVolume / 独占锁检查"| CEPH
    CSI_N -->|"krbd / rbd map 映射 /dev/rbd0"| CEPH

    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef side fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef drv fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef stor fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class API,KL api
    class EP,EA,ER,ES,REG side
    class CSI_C,CSI_N drv
    class CEPH stor
```

图 3 Kubernetes API Server、CSI 官方 Sidecar 容器组与节点 kubelet 的全路径协作架构

拿图 3 里的 Ceph RBD 落地路径来走一遍，所有抽象概念立刻都会变得栩栩如生：当一份 PVC 申请 100 GiB 块存储时，控制面的 `external-provisioner` 触发 `ceph-csi` 调用 `CreateVolume` 在 Ceph RADOS 池里划出一张按 4 MiB 对象条带化且精简配置（Thin Provisioning）的 RBD 镜像；随后调度到某节点后，节点上的 `kubelet` 通过 `csi.sock` 调起 `ceph-csi` Node 插件的 `NodeStageVolume`，由容器里封装好的内核客户端驱动 `krbd`（或在老内核环境下改用用户态 `rbd-nbd`）把远端 RBD 镜像映射成本地 `/dev/rbd0` 块设备、做完 `mkfs.ext4` 后挂载到 `globalmount`，最后在 `NodePublishVolume` 里再绑定挂载进业务容器。关于 Ceph 底层 RADOS 对象如何映射 RBD 扇区、快照与写时复制克隆以及 `krbd` 与 `librbd` 两条客户端栈的深层差异，你可以结合站内的 [[中间件/Ceph/00 专栏导览|Ceph 专栏]] 与 [[中间件/Ceph/07 RBD 块存储——快照、克隆与 Kubernetes CSI|Ceph RBD 块存储]] 进一步对照学习。

## VolumeManager 与 AttachDetachController：双状态机驱动的幂等调谐

前面三节把外部协议和容器组件都讲透了，现在我们终于可以钻进 Kubernetes 存储子系统内部最核心、也最耐人寻味的调度引擎：`kubelet` 节点侧的 `VolumeManager`（源码位于 `pkg/kubelet/volumemanager/`）以及控制面 `kube-controller-manager` 里的 `AttachDetachController`（源码位于 `pkg/controller/volume/attachdetach/`）。

在动手看它们的结构之前，我们先问一个直击灵魂的架构问题：**为什么挂载和卸载卷不能写成「收到 Pod 事件就调 Mount、删 Pod 就调 Unmount」的简单回调？**

只要你把这种天真的事件回调放进真实集群里跑一分钟，立刻会在三个地方当场撞墙：

第一，事件丢失与进程重启怎么办？假如 `kubelet` 刚调到一半挂了重启，内存里所有回调栈全部清零，等它重新拉起来时，节点上可能已经挂了一半盘、Pod 也可能早已在它关机期间被管理员删掉了——如果没有一套独立于事件流的账本重算机制，那些半截挂载点永远没人收拾。

第二，同一台节点上的并发 Pod 共享同一块盘怎么办？假如 Pod A 和 Pod B 同时落在 `node-05` 上共用一块只读卷，或者 Pod A 正在销毁卸载、同一毫秒 Pod B 又想挂载同一块盘，简单的事件回调会让两个并发 goroutine 同时对同一个设备节点跑 `mkfs` 或一边 `mount` 一边 `umount`，直接把内核挂载树撕裂。

第三，慢速存储阻塞怎么办？远端云盘接口超时一分钟或者大盘正在跑 `fsck`，绝对不能把整个 `kubelet` 主控制循环卡死。

为了在任何异常、并发与进程崩溃下依然收敛到绝对正确的终态，Kubernetes 团队在 `AttachDetachController` 与 `kubelet VolumeManager` 里，不约而同地采用了完全同构的一套水平触发设计——**Desired State of World（期望状态账本，DSW）vs Actual State of World（实际状态账本，ASW）双循环调谐状态机。**

我们先走进 `node-05` 上的 `kubelet VolumeManager` 内部，看清楚这套引擎里的四大核心齿轮是怎么紧密配合转动起来的。

第一个齿轮叫作 `DesiredStateOfWorldPopulator`（期望状态填充器）。它就像一个勤劳的巡检员，每隔 100 毫秒左右扫描一遍本节点 `PodManager` 里的最新 Pod 列表（并结合容器是否已经终止退出的状态），在内存中维护出一张 `DesiredStateOfWorld` 表——表里清清楚楚记录着：「当前有哪些活跃 Pod 需要用到哪些卷（按唯一 `uniqueVolumeName` 标识），以及对应挂载配置是什么」。当一只 Pod 被删除或者彻底运行终止时，填充器就会把这只 Pod 从对应的卷引用名单里划掉；如果某个卷下面挂的所有 Pod 全都被划空了，这条卷就会从 DSW 里彻底消失。

第二个齿轮叫作 `ActualStateOfWorld`（实际状态账本）。它记录的则是「此时此刻宿主机内核里到底已经挂好了哪些东西」：包括某块卷是不是已经完成附着、是不是已经做完 `NodeStageVolume` 全局挂载（`globalMounted`）、具体已经成功 `NodePublishVolume` 绑定进哪几只 Pod 的目录（`mountedToPod`），以及对应的卷名称是不是已经上报进了 `Node.status.volumesInUse`。

特别关键的一步在于 `kubelet` 冷启动与升级重启时的状态恢复：试想一台生产节点上正稳稳跑着 40 只带持久化盘的业务 Pod，此时运维人员为了升级 `kubelet` 版本执行了 `systemctl restart kubelet`。当新的 `kubelet` 进程拉起来时，内存里原来的 `ActualStateOfWorld` 账本已经全部归零清空。如果不先恢复历史现场，`Reconciler` 就会误以为这 40 块早已挂好的盘全都还没挂载，进而对正在狂飙写入的数据库盘再次调用 `NodeStageVolume` 甚至反复尝试格式化；更糟的是，如果此时有某只 Pod 在 `kubelet` 停机窗口恰好被用户删掉了，空空如也的 `ActualStateOfWorld` 压根不知道宿主机上还残留着它的挂载目录，从而永久泄露成为僵尸挂载点。

因此，在进入主调谐循环之前，`VolumeManager` 会先阻塞运行一遍 **`ReconstructVolumes`（卷现场重建）** 流程：它主动扫描宿主机 `/var/lib/kubelet/pods/` 目录树以及内核 `/proc/mounts`（或 `mountinfo`）挂载信息，对照 CSI 目录特征反推出当前哪些 Pod 已经挂载了哪些卷、哪些全局暂存目录依然处于活跃挂载态，把这些活生生的现场事实重新填回 `ActualStateOfWorld` 账本里。等到重建完毕、`Reconciler` 正式开始转第一圈时，存量健康业务 Pod 纹丝不动，而在停机期间已经被删掉的 Pod 则立刻会在 ASW 里被识别为「多余残留」，顺滑地进入清理卸载流程。

同时，在漫长的运行期里，`VolumeManager` 还会周期性运行 `VerifyVolumesAreAttached` 对账协程（约每分钟核对一次 `Node.status.volumesAttached`）：万一控制面在某次节点短暂失联期间已经超时强行把某块盘从本节点摘走，`kubelet` 恢复连网后一核对发现该卷已不在 `volumesAttached` 列表里，就会立刻修正自己的 ASW 记录，绝不拿着过期的本地状态继续对外误导。

第三个齿轮就是驱动状态收敛的 `Reconciler`（调谐循环）与异步 `OperationExecutor`（操作执行器）。下面这段精简后的 Go 伪代码还原了 `pkg/kubelet/volumemanager/reconciler/reconciler.go` 里每隔 100 毫秒执行一次的核心逻辑：

```go
func (rc *reconciler) reconcile() {
    // 1. 逆向清理：遍历 ASW 中已挂载到 Pod 的记录，若 DSW 里不再需要，则执行 UnmountVolume (NodeUnpublish)
    for _, mountedVol := range rc.actualStateOfWorld.GetMountedVolumes() {
        if !rc.desiredStateOfWorld.PodExistsInVolume(mountedVol.PodName, mountedVol.VolumeName) {
            // 提交异步 Unmount 任务；内部受 NestedPendingOperations 互斥锁保护，确保同卷同 Pod 不并发冲突
            rc.operationExecutor.UnmountVolume(mountedVol, rc.actualStateOfWorld)
        }
    }

    // 2. 正向挂载：遍历 DSW 中期望挂载的卷和 Pod，若 ASW 中尚未就绪，则推入挂载流程
    for _, volumeToMount := range rc.desiredStateOfWorld.GetVolumesToMount() {
        if !rc.actualStateOfWorld.IsVolumeAttachedToNode(volumeToMount.VolumeName) {
            continue // 等待控制面 AttachDetachController 完成插盘（若 attachRequired=false 则默认视为已附着）
        }
        if !rc.actualStateOfWorld.IsVolumeGloballyMounted(volumeToMount.VolumeName) {
            // 先执行一次 MountDevice (NodeStageVolume)，成功后更新 ASW 的 globalMounted=true
            rc.operationExecutor.MountVolume(..., waitForAttach, rc.actualStateOfWorld)
        } else {
            // 全局已挂载到位，直接执行 SetUp (NodePublishVolume) bind mount 到目标 Pod
            rc.operationExecutor.MountVolume(..., rc.actualStateOfWorld)
        }
    }

    // 3. 设备级卸载：遍历 ASW 中全局挂载的设备，若已没有任何 Pod 引用且 DSW 不再需要，执行 UnmountDevice (NodeUnstage)
    rc.unmountDetachDevices()
}
```

盯紧上面这三段 `for` 循环以及里面的防重入保护机制。你一眼就能看出它为什么如此抗摔打。

首先，`Reconciler` 每次只做轻量级的内存状态比对，真正耗时的 `NodeStageVolume`、`NodePublishVolume`、`NodeUnpublishVolume` 或 `NodeUnstageVolume` 全部交给后台线程池异步执行；而为了防止同一块盘在上一轮操作还没结束时被下一轮 `reconcile()` 重复拉起两个互相打架的线程，`OperationExecutor` 内部配备了一把精细到 `(uniqueVolumeName, podName)` 粒度的并发控制锁 `NestedPendingOperations`——只要某块盘的某个挂载或卸载 goroutine 还在运行，后续针对同一对象的操作就会被自动跳过，直到当前操作成功或退避超时释放锁后，下一轮循环才继续推进。如果某次操作因为临时网络抖动或者 CSI 插件返回了 `Aborted`（表示该卷正有另一项操作未完）而失败，`NestedPendingOperations` 还会记录指数退避时间戳（从半秒一路翻倍直到两分钟封顶），避免每 100 毫秒把底层存储接口打成雪崩。

其次，看懂上面伪代码的第 1 步和第 3 步之间的顺序配合，你也就明白了为什么**多 Pod 共享同卷时绝对不会提前误删设备**：只要这台节点上还有任意一只 Pod 留在 `ActualStateOfWorld` 的引用里，第 3 步 `unmountDetachDevices()` 就绝不会动手调 `NodeUnstageVolume`，必须等到所有相关 Pod 都走完第 1 步完成 `NodeUnpublishVolume` 之后，才安全卸掉 `globalmount` 并把该卷从 `Node.status.volumesInUse` 中安全剔除；而且直到 `ActualStateOfWorld` 确认目标 Pod 旗下所有卷都已完成卸载，节点侧才会允许该 Pod 彻底抹除 `Pod` 对象终止退出。

这还顺带解释了运维人员在 `kubelet` 日志里经常撞见的一条经典报错：`Orphaned pod "<pod-uid>" found, but volumes are still mounted`（或者 `error cleaning subpaths`）。每当 `kubelet` 的垃圾清理循环准备删除一个已经被 API Server 彻底抹除的 Pod 本地目录 `/var/lib/kubelet/pods/<pod-uid>` 时，它都会先反向检查一遍这里面有没有还挂着活跃挂载点的子目录：如果因为存储插件异常或者内核进程占用导致 `NodeUnpublishVolume` 还没成功卸掉，清理器宁可不断打这条孤儿警告延迟删除目录，也绝不会直接一刀 `rm -rf` 删过去——因为贸然对一个还没卸载的远端分布式文件系统或共享卷目录执行递归删除，可能会把远程存储池里尚存的用户业务数据彻底清空。

而且在很多生产排障案例里，工程师还会把控制面 `AttachDetachController` 的两类日志混为一谈：如果控制器日志出现 `failed to get node` 或 `attach refused because volume is already attached`，说明 `AttachDetachController` 在核对全局 `ActualStateOfWorld` 时发现这块 `ReadWriteOnce` 卷已经被别的节点占用了；而如果日志里打出 `volume is not safe to detach` 并持续等待，则说明控制面的 `DSW` 早已决定摘掉这块盘，卡住它的唯一原因是目标节点上的 `kubelet VolumeManager` 迟迟没有清空 `Node.status.volumesInUse`——两份日志合在一起看，一秒就能把职责切分在控制面还是节点侧。

而如果我们把视线再移回到控制面 `kube-controller-manager` 里的 `AttachDetachController`，你会惊喜地发现它内部运行着一套与节点侧如出一辙的双账本镜像引擎：它的 `DesiredStateOfWorld` 靠 Informer Watch 集群里的 `Pod`、`Node`、`PVC` 和 `PV` 来填充（记录「哪块卷应该插在哪台节点上」），它的 `ActualStateOfWorld` 则靠 Watch `VolumeAttachment` 与 `Node.status.volumesAttached` 来维持（记录「哪块卷此刻真插在哪台节点上」）。下面同样是一段还原 `pkg/controller/volume/attachdetach/reconciler/reconciler.go` 精髓的简化伪代码：

```go
func (rc *reconciler) reconcile() {
    // 1. 先检查卸载：遍历 ASW 中已附着在节点上的卷，若 DSW 里不再需要，进入安全摘盘门禁
    for _, attachedVol := range rc.actualStateOfWorld.GetAttachedVolumes() {
        if !rc.desiredStateOfWorld.VolumeExists(attachedVol.VolumeName, attachedVol.NodeName) {
            // 关键门禁：查 Node.status.volumesInUse 是否仍在挂载；只有安全或节点失联超时 6 分钟才强制 Detach
            if rc.isVolumeSafeToDetach(attachedVol) {
                rc.attacherDetacher.DetachVolume(attachedVol, rc.actualStateOfWorld)
            }
        }
    }

    // 2. 再检查附着：遍历 DSW 中期望附着的卷，确认未在其他节点独占挂载后执行 Attach
    for _, volumeToAttach := range rc.desiredStateOfWorld.GetVolumesToAttach() {
        if !rc.actualStateOfWorld.IsVolumeAttachedToNode(volumeToAttach.VolumeName, volumeToAttach.NodeName) {
            if !rc.actualStateOfWorld.IsVolumeAttachedToAnotherNode(volumeToAttach.VolumeName) {
                rc.attacherDetacher.AttachVolume(volumeToAttach, rc.actualStateOfWorld)
            }
        }
    }
}
```

结合上面这两段跨越控制面和计算节点的伪代码，你就能把前一篇留下的所有伏笔全部连成一线：第 1 步里的 `isVolumeSafeToDetach()` 正是盯着 `Node.status.volumesInUse` 与 6 分钟 `maxWaitForUnmountDuration` 守护数据安全的关口；而第 2 步里的 `IsVolumeAttachedToAnotherNode()` 正是 `Multi-Attach error` 在控制面直接把请求拦在门外的真实源码位置。

我把控制面 `AttachDetachController` 与节点侧 `kubelet VolumeManager` 这两套跨进程双状态机是如何通过 API Server 里的 `VolumeAttachment` 与 `Node.status.volumesInUse` 严丝合缝咬合起来的完整运作图画在了下面：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph AD_BOX["控制面 AttachDetachController"]
        AD_DSW["DSW 期望表<br/>（Watch Pod/PV/Node）"]
        AD_ASW["ASW 实际表<br/>（Watch VolumeAttachment）"]
        AD_REC["Reconciler 调谐循环<br/>检查 volumesInUse 安全门禁"]
        AD_DSW & AD_ASW --> AD_REC
    end

    API["API Server 状态枢纽<br/>VolumeAttachment / volumesAttached / volumesInUse"]

    subgraph VM_BOX["节点 kubelet VolumeManager"]
        VM_POP["Populator<br/>扫描 PodManager 写 DSW"]
        VM_REC["Reconciler（100ms 周期）<br/>NestedPendingOperations 互斥锁"]
        VM_ASW["ASW 实际表<br/>（启动 Reconstruct 扫描宿主机目录）"]
        VM_POP --> VM_REC
        VM_ASW --> VM_REC
    end

    AD_REC -->|"1. 创建/删除 VA 触发 ControllerPublish/Unpublish"| API
    API -->|"2. 通知 volumesAttached 就绪"| VM_REC
    VM_REC -->|"3. 调用 NodeStage / NodePublish 并更新 volumesInUse"| API
    API -->|"4. volumesInUse 清空，放行 Detach"| AD_REC

    classDef ctl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef node fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class AD_DSW,AD_ASW,AD_REC ctl
    class API api
    class VM_POP,VM_REC,VM_ASW node
```

图 4 控制面 AttachDetachController 与节点 kubelet VolumeManager 跨边界双状态机调谐模型

从上图中不难看出这套双状态机架构真正的精髓所在：**Kubernetes 不依赖脆弱的一次性事件，而是用两张独立比对的期望/实际状态表在故障重启后幂等收敛。** 无论中间发生网络丢包、API 重连还是 `kubelet` 崩溃重启，双循环只需几秒钟重建并对比本地账本，就能自动把中断在半路的挂盘与摘盘流程稳妥地推向最终一致状态。

## 生产级高发深坑：fsGroup 权限风暴、挂载残留与 CSI 排障边界

把 CSI 三组接口、Sidecar 协作网和 `VolumeManager` 双状态机都掌握到源码级之后，最后我们必须把脚步落在真实生产集群里最容易把工程师折磨到凌晨三点的几处高频深坑上，看清原理是怎么直接解释现象的。

第一座排在榜首的大坑，就是 `fsGroup` 递归 `chown/chmod` 引发的百万小文件大盘启动超时。

故事往往是这样开始的：为了遵循容器安全最佳实践，安全团队要求所有业务容器都必须加上 `runAsNonRoot: true` 与 `runAsUser: 1000` 以非 root 普通用户身份跑起来。可紧接着开发就来报障了——Pod 挂上一块刚刚格式化好的全新 `ext4` 或 `XFS` 云盘后，由于块设备刚格式化出来的根目录默认属主是 `root:root`、权限为 `0755`，容器里的 `1000` 号业务进程往 `/var/lib/data` 里写第一个字节就直接报 `Permission denied` 崩溃退出。

为了解决非 root 容器读写持久化卷的权限矛盾，Kubernetes 在 Pod 的 `spec.securityContext` 下提供了一个非常顺手的字段：`fsGroup: 1000`。一旦写上它，`kubelet` 不仅会把 `1000` 加进容器进程的补充组（Supplementary Groups）里，还会在每次挂载阶段调用 `SetVolumeOwnership` 修改目录权限——把卷内文件的属组改成 `1000`、给目录加上 `g+s`（`setgid`，确保后续新建子文件自动继承 `1000` 属组），并确保文件具备组读写权限（`g+rwX`）。

在测试环境里盘只有几十 MB 几个文件时，一切丝滑顺畅。可一旦业务在线上跑了半年，这块盘里攒下了 100 万个零碎小文件（譬如 Prometheus TSDB 块、Elasticsearch 分片、海量日志切片或 AI 多模态训练图片），某天因为宿主机例行维护，这个 Pod 飘到新节点重启了一回，诡异的事情发生了：Pod 整整卡在 `ContainerCreating` 状态半个小时毫无动静，最后 `kubectl describe pod` 爆出挂载超时，登到宿主机上一查，`ps aux` 和内核状态里正趴着一个把单核 CPU 和磁盘 IOPS 吃满的 `kubelet` 文件递归遍历操作。

根源其实冷酷得一目了然：**在未显式指定 `fsGroupChangePolicy` 的默认情况下，Kubernetes 每次挂载都采用 `Always` 策略递归遍历整盘执行权限修改。**

不妨简单算一笔 I/O 时间账：100 万个文件每个都需要至少执行一次 `lstat()` 和一次元属性更新（`chown`/`chmod`），在受云盘 IOPS 配额（比如 `3000 IOPS`）限制的块设备上，仅仅改一遍这 100 万个 inode 的元数据就轻松消耗掉数百万次随机小 I/O，耗时轻则五六分钟、重则二十多分钟。更致命的是在 `VolumeManager` 的模型里，这次递归改权限恰好死死占着前面讲过的 `NestedPendingOperations` 互斥锁——在它彻底走完或者超时中断之前，这块盘上的一切后续操作全部原地卡死。

要彻底平息这场权限风暴，你在现代 Kubernetes（自 v1.23 稳定 GA）里只需要在 Pod 的安全上下文里加上一行核心配置，再核对一下存储驱动的 `CSIDriver` 策略即可：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: tsdb-server-0
spec:
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
    fsGroupChangePolicy: OnRootMismatch
  containers:
  - name: prometheus
    image: prom/prometheus:v3.0.0
    volumeMounts:
    - { name: tsdb-data, mountPath: /prometheus }
```

把目光停在上面那行 `fsGroupChangePolicy: OnRootMismatch` 上。加上它之后，`kubelet` 在每次挂载时不再一上来就盲目全盘扫描，而是先只检查挂载卷最顶层根目录的权限位与属组 GID（耗时仅微秒级 `O(1)` 复杂度）：只有当根目录自身的属组还不是 `1000` 或者缺乏组读写及 `setgid` 标志时（通常也就是全新空白盘首次挂载的那一次），才触发递归修改；而往后每一次 Pod 重建、升级或迁移挂载时，只要看到根目录已经匹配，就直接秒级跳过全盘扫描瞬间启动容器。

顺带提一句与它如出一辙的另一只性能杀手：在启用了 SELinux 强制模式的节点（如 RHEL/OpenShift/Rocky Linux 发行版）上，早年的挂载逻辑也会在每次挂载时对整盘运行一次递归的 SELinux 上下文重打标，同样会把百万小文件大盘拖死；而借助前文 `CSIDriver` 示例里提到的 `seLinuxMount: true`（KEP-1710），`kubelet` 可以直接在内核 `mount` 选项里附带 `-o context=...` 一次搞定上下文隔离，耗时同样压回毫秒级。

更进一步地，如果你用的是支持原生在挂载参数里传递组 ID 的现代存储插件（例如新版 `CSIDriver` 通过声明支持 `DelegateFSGroupToCSIDriver` 特性把 `volume_mount_group` 直接交给 `NodeStageVolume` 或 `NodePublishVolume`，甚至配合支持内核 idmapped mounts 的文件系统），驱动可以在挂载那一刻从底层直接完成属主映射，连第一次递归扫盘都能彻底省掉。为了让你在实际配置 `CSIDriver` 时快速摸清 `fsGroupPolicy` 三个枚举值的行为差异，我把它们的生效机制整理成了下面这张对照表：

| `CSIDriver.spec.fsGroupPolicy` | Kubernetes 对该卷权限的介入方式 | 适用场景与常见误区 |
| :--- | :--- | :--- |
| `ReadWriteOnceWithFSType`（默认） | 仅当卷具备单一 `fsType` 且声明了 `RWO`（含 `RWOP`）才修改属主 | 绝大多数云盘、Ceph RBD 等块存储安全默认值；多节点 `RWX` 卷不改权限 |
| `File` | 无论访问模式和 `fsType`，强制按 `fsGroupChangePolicy` 校验修改 | 明确支持共享文件权限修改的专用文件系统，慎用在大文件存储上 |
| `None` | `kubelet` 完全跳过属主修改，全权交由底层存储或应用自身处理 | NFS、SMB 等不支持客户端 `chown` 的存储；配置后 Pod 写 `fsGroup` 不会报错但也无效 |

对照上表就能立刻看清，NFS 这类往往把 `CSIDriver.spec.fsGroupPolicy` 设为 `None` 的网络文件系统，哪怕你在 Pod 里写了 `fsGroup: 1000` 也是毫无反应的——此时如果业务容器以非 root 运行报无权写入，正确出路是在 NFS 服务端配置 `anonuid`/`anongid` 映射，或在一次性 `initContainer` 中按需精准执行 `chown`。而如果确实有旧应用被迫使用无法改源码的巨大单卷，也可以把只读历史归档大文件放到单独 PVC 里不加 `fsGroup`，只对需要频繁写入的小型工作卷设置 `fsGroup` 缩小扫描范围。

除了 `fsGroup` 风暴之外，在真实线上运维 CSI 存储插件时，还有两条极其磨人的边界陷阱必须提前设防。

第一条是**CSI 插件实现必须死守「每一步调用全部幂等」的契约**。前文你已经看到，`kubelet VolumeManager` 与 `AttachDetachController` 的双循环调谐会毫不留情地对失败或超时步骤反复重试。假如你的团队自研或选用了某个冷门开源 CSI 插件，它的 `DeleteVolume` 在底层盘已经被删光后再次被调用时不是返回 `OK` 而是抛出 `InternalError`，或者它的 `NodeUnstageVolume` 看到路径早就卸载干净了却报错退出，那 `VolumeManager` 的 `ActualStateOfWorld` 就会永远认为卸载没完成，最终拖着整个 Pod 和 PV 死死卡在 `Terminating` 纹丝不动。因此上线任何自研或第三方 CSI 驱动前，必须跑一遍官方标准 `csi-sanity` 幂等性与并发压力测试套件——这套由 Kubernetes SIG Storage 维护的端到端验收工具会自动对插件连续发起重复 `CreateVolume`、乱序 `NodeStage`/`NodeUnstage`、对不存在路径反复调 `NodeUnpublish` 以及并发抢占压测，能提前把绝大多数平时测试根本撞不出来的状态机漏洞当场打回原形。

第二条则是区分 CSI 节点缓存残留与容器内僵尸进程锁死的卸载卡死。当某台节点上出现 Pod 一直卡在 `Terminating`，且 `kubelet` 日志持续刷出 `NodeUnpublishVolume failed: target is busy` 或 `device or resource busy` 时，千万别一股脑去重启 `csi-node` DaemonSet——此时往往是宿主机内核里某个残余进程（甚至可能是宿主机上的监控采集脚本、备份任务或陷入 `D` 状态的僵死容器进程）还捏着那个 `/var/lib/kubelet/pods/.../mount` 下的打开文件句柄。最稳妥的排障动作是用下面这组指令顺着挂载路径查出真正占着目录的 PID：

```bash
# 在宿主机上定位到底是谁仍持有待卸载的 Pod 挂载点句柄
$ fuser -vm /var/lib/kubelet/pods/7d8e9f01-.../volumes/kubernetes.io~csi/pvc-91a3-8822-01/mount
$ lsof +f -- /var/lib/kubelet/pods/7d8e9f01-.../volumes/kubernetes.io~csi/pvc-91a3-8822-01/mount
```

通过上面这两行定位出占用的宿主或残余进程并妥善清理释放句柄后，不需要任何人工重启，`VolumeManager` 在下一轮 100 毫秒调谐里就会自己顺滑地完成 `NodeUnpublishVolume` 与 `NodeUnstageVolume` 清理工作；这里切忌图省事直接往挂载点上砸一条 `umount -l`（懒卸载），因为懒卸载仅仅是把目录树从全局命名空间里摘掉让 `kubelet` 误以为卸载完成了，实际上后台那个死锁进程依然攥着旧文件系统句柄继续往磁盘写脏页，一旦紧接着触发控制面 `Detach` 摘盘，瞬间就会演变成跨节点数据撕裂；只有在确认该节点已经没有任何可用负载且内核进程彻底陷入不可恢复的 `D` 状态时，才应该通过 `kubectl drain` 配合节点重启完成最终保底的彻底清理。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes CSI 存储插件体系从历史演进、标准接口、Sidecar 协作机制到内部状态机与生产边界的全貌。

回顾整篇的推演主线，我们先顺着存储插件的十年演进史看清了为什么必须放弃绑定内核发版的 In-Tree 驱动和依赖宿主机环境铺包的 FlexVolume，并结合 `CSIMigration` 平滑过渡机制与 `Bidirectional` 挂载传播理解了为什么要转向以 gRPC 和容器化交付为核心的 Out-of-Tree CSI 架构；随后完整拆解了 CSI `Identity`、`Controller` 与 `Node` 三组接口、`SINGLE_NODE_SINGLE_WRITER` 能力映射以及 `CSIDriver`、`CSINode` 对象的职责边界，借助控制面四类官方 Sidecar、`node-driver-registrar` 注册发现以及 Ceph RBD 实际路径还原了外部驱动无缝融入 Kubernetes 的实现全貌；接着深入 `kubelet VolumeManager` 与 `AttachDetachController` 内部，用 `DesiredStateOfWorld` 与 `ActualStateOfWorld` 双循环调谐模型、`ReconstructVolumes` 冷启恢复、`VerifyVolumesAreAttached` 对账及 `NestedPendingOperations` 互斥锁解释了系统如何扛住高并发共享、网络超时和节点重启崩溃；最后以百万小文件卷上 `fsGroupChangePolicy: Always` 引发的递归权限风暴与 `OnRootMismatch`、`seLinuxMount` 治本方案收束了生产实战边界。

至此，我们已经完整走完了 Kubernetes 存储与配置体系的三部曲（从第 12 篇的 `ConfigMap`/`Secret`/`Projected Volume`、第 13 篇的 `PV`/`PVC`/`StorageClass` 到本篇的 CSI 插件与 `VolumeManager` 状态机），连同前面探讨过的 CRI 容器运行时体系，计算节点上的「容器运行时」和「持久化存储」两大标准扩展接口已经全部清晰呈现。而在下一篇 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|Kubernetes 网络模型与 CNI 跨主机通信]] 中，我们将迎回这组扩展铁三角的最后一块拼图——CNI 容器网络接口，看看来自不同宿主机上的成千上万个 Pod 究竟是如何在不靠 NAT 的前提下直连互通的。

## 参考资料

1. Container Storage Interface (CSI) Specification (`csi.proto`): https://github.com/container-storage-interface/spec/blob/master/spec.md
2. Kubernetes CSI Developer Documentation (Sidecar Containers & Deployment Architecture): https://kubernetes-csi.github.io/docs/
3. Kubernetes Official Documentation, *Configure Volume Permission and Ownership Change Policy for Pods (`fsGroupChangePolicy`)*: https://kubernetes.io/docs/tasks/configure-pod-container/security-context/#configure-volume-permission-and-ownership-change-policy-for-pods
4. Kubernetes Official Documentation, *CSI Drivers & Node Plugin Registration*: https://kubernetes.io/docs/concepts/storage/volumes/#csi
5. Kubernetes Source Code, `pkg/kubelet/volumemanager/` & `pkg/controller/volume/attachdetach/`: https://github.com/kubernetes/kubernetes/tree/master/pkg/kubelet/volumemanager
6. Ceph CSI Project Architecture & RBD CSI Documentation: https://github.com/ceph/ceph-csi
