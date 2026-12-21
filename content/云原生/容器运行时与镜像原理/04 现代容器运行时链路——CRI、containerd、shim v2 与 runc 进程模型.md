---
title: "04 现代容器运行时链路——CRI、containerd、shim v2 与 runc 进程模型"
date: 2026-12-16
tags: [云原生, 容器, Kubernetes, Linux, 运维]
keywords: [CRI, containerd, containerd-shim-runc-v2, runc, dockershim, OCI, CRI Streaming, KEP-4006, WebSocket, nsexec, memfd_create, CVE-2019-5736, crictl, ctr]
aliases: [现代容器运行时链路, CRI与containerd原理, shim v2进程模型]
---

# 04 现代容器运行时链路——CRI、containerd、shim v2 与 runc 进程模型

**摘要：**

在前面三篇文章中，我们已经把容器在 Linux 内核里的三块基石拆解清楚：Namespace 负责改写视图，Cgroups 负责限制资源，OverlayFS 负责组装分层文件系统，而 OCI 规范则把这三样能力装进了由配置清单与根目录树构成的标准运行包里。但一个很现实的工程问题立刻就摆在面前：Kubernetes 节点代理 `kubelet` 并不会亲自去执行系统调用拉起隔离进程，从集群把 Pod 调度到宿主机、发起交互式终端或实时日志读取命令，到节点上真正跑起受限的业务主程序，中间究竟隔着几层常驻守护进程与通信协议？本文沿着「容器运行时接口抽象与移除旧适配层 → 七跳启动链路 → 垫片进程托管机制 → 低层执行器两阶段状态机与单线程自举和内存密封防逃逸 → 交互流式通道与协议升级 → 节点排障实战」这条完整因果主线，为你彻底还原现代容器运行时的进程模型与调用路径。通过深入剖析 `pstree` 真实进程树、`PR_SET_CHILD_SUBREAPER` 孤儿收割机制、C 语言构造段三阶段跳转、`CVE-2019-5736` 防御原理以及从 SPDY 升级到 KEP-4006 WebSocket 的全过程，你将彻底告别黑盒猜测，建立起清晰的生产节点排障能力。

## 从移除 dockershim 说起：为什么 Kubernetes 需要 CRI 抽象

今天我和你分享的主题是：现代容器运行时的完整调用链路，以及隐藏在 `kubelet`、CRI、`containerd`、`shim v2` 和 `runc` 背后的进程模型设计。

在前面三篇文章中，我们已经反复验证过一个核心结论：容器的本质只是宿主机上受到 Namespace、Cgroups 和 `rootfs` 约束的普通进程，而 OCI（Open Container Initiative，开放容器倡议）运行时标准则定义了如何用一份 `config.json` 和一个 `rootfs` 目录把进程拉起来。

不过，一旦我们把视角从单机实验抬高到成千上万台节点的 Kubernetes 集群时，新的架构问题就出现了：作为节点代理的 `kubelet`，到底应该通过什么方式去启动、停止和监控节点上的容器呢？

在 Kubernetes 诞生的早期阶段，这个问题其实并没有标准答案。当时的容器生态几乎被 Docker 一家垄断，所以 `kubelet` 代码库里最初的做法非常直接——在内部硬编码调用 Docker Daemon（即 `dockerd`）的 HTTP API。

随后不久，CoreOS 推出了主打标准化的 `rkt` 容器引擎，于是社区又不得不把 `rkt` 的调用代码也硬塞进 `kubelet` 源码里。随着越来越多的项目希望接入 Kubernetes，每次新增一种运行时就去修改和重新编译核心 `kubelet` 二进制的做法，显然已经走到了死胡同。

为了彻底解耦编排层与运行时层，Kubernetes 在 2016 年底的 v1.5 版本中正式推出了 CRI（Container Runtime Interface，容器运行时接口）。**CRI 把节点对容器引擎的全部诉求收敛成了一组标准的 gRPC 协议，从此 `kubelet` 只认接口、不绑死任何具体实现。**

这批接口特意裁剪得非常克制，它完全不关心镜像怎么构建、Dockerfile 怎么解析，也不关心上层网络插件的具体拓扑，只定义了两个核心的 gRPC Service：`ImageService` 和 `RuntimeService`。我们可以直接看一眼 Kubernetes CRI protobuf（`staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto`）中最核心的方法定义：

```protobuf
service RuntimeService {
    rpc RunPodSandbox(RunPodSandboxRequest) returns (RunPodSandboxResponse) {}
    rpc StopPodSandbox(StopPodSandboxRequest) returns (StopPodSandboxResponse) {}
    rpc RemovePodSandbox(RemovePodSandboxRequest) returns (RemovePodSandboxResponse) {}
    rpc CreateContainer(CreateContainerRequest) returns (CreateContainerResponse) {}
    rpc StartContainer(StartContainerRequest) returns (StartContainerResponse) {}
    rpc StopContainer(StopContainerRequest) returns (StopContainerResponse) {}
    rpc RemoveContainer(RemoveContainerRequest) returns (RemoveContainerResponse) {}
    rpc ExecSync(ExecSyncRequest) returns (ExecSyncResponse) {}
    rpc Exec(ExecRequest) returns (ExecResponse) {}
    rpc UpdateContainerResources(UpdateContainerResourcesRequest) returns (UpdateContainerResourcesResponse) {}
}

service ImageService {
    rpc ListImages(ListImagesRequest) returns (ListImagesResponse) {}
    rpc ImageStatus(ImageStatusRequest) returns (ImageStatusResponse) {}
    rpc PullImage(PullImageRequest) returns (PullImageResponse) {}
    rpc RemoveImage(RemoveImageRequest) returns (RemoveImageResponse) {}
    rpc ImageFsInfo(ImageFsInfoRequest) returns (ImageFsInfoResponse) {}
}
```

把目光停在上面的 RPC 列表上，你可以看到这套接口几乎就是对节点编排生命周期的最小化抽象：`RuntimeService` 先用 `RunPodSandbox` 建好 Pod 沙箱，再用 `CreateContainer` 与 `StartContainer` 拉起业务容器，运行期间支持 `ExecSync` 探针检查、`UpdateContainerResources` 原地调整 Cgroups 配额，销毁时逆序执行 `StopContainer`、`RemoveContainer` 和 `RemovePodSandbox`。

而 `ImageService` 则只管拉取、查询、清理镜像和上报镜像磁盘空间。只要任何一个底层运行时实现了这组 protobuf 协议，就能无缝接入任何版本的 Kubernetes 集群。

这也直接催生了两条截然不同的 CRI 实现路线。一条是以 `containerd` 为代表的高层通用运行时，它在 `containerd` 1.1 版本之后直接把原本独立的 `cri-containerd` 进程合入主仓库作为一个原生插件运行，既服务 Kubernetes，也服务单机工具和 Docker。

另一条则是 Red Hat 主导的 `CRI-O`，它从诞生之初就只为 Kubernetes 服务，不做任何通用引擎功能，底层直接使用 `containers/image`、`containers/storage` 配合 C 语言写的轻量监控进程 `conmon` 来驱动 `runc` 或 `crun`。两者的共同点是全部站在同一套 CRI 标准背后，因此你在生产集群里甚至可以按节点组混用它们。

> [!note] 备注：CRI 与 OCI 的职责分工
> 很多初学者容易混淆 CRI 和 OCI，其实两者的作用域非常清晰：OCI 是单容器级别的低层「进程打包与执行标准」，管的是一个容器怎么在内核里创建出来；而 CRI 是 Pod 级别的高层「编排对接标准」，管的是 `kubelet` 怎样向节点运行时下发整个 Pod 沙箱与多容器生命周期指令。

接口立起来之后，问题并没有立刻解决。因为当时绝大多数生产集群依然跑在 Docker 之上，而 `dockerd` 作为一个早于 CRI 诞生的庞大引擎，原生并不实现 CRI gRPC 接口。

为了不让存量用户无法升级，Kubernetes 不得不在 `kubelet` 源码里临时保留了一层名叫 `dockershim` 的适配器，用来把 `kubelet` 发出的 CRI 请求现场翻译成 Docker 的 REST API，再交给 `dockerd` 去处理。

偏偏在这个时候，Docker 自己也在 2016 年的 1.11 版本完成了一次内部大拆解，把原本大而全的守护进程拆出了专门负责容器生命周期的高层运行时 `containerd`，以及负责按 OCI 规范拉起进程的底层工具 `runc`，并在同年底把 `containerd` 捐献给了 CNCF（Cloud Native Computing Foundation，云原生计算基金会）。

于是，整个 Kubernetes 节点上的容器启动链路，就变成了下面这副既冗长又别扭的模样：`kubelet` 先调用内置的 `dockershim`，`dockershim` 把请求转成 HTTP 发给 `dockerd`，`dockerd` 再通过 gRPC 转发给 `containerd`，`containerd` 拉起 `containerd-shim`，最后由 `shim` 去调用 `runc` 创建容器进程。

你可以把 `dockershim` 和 `dockerd` 在这条链路里的位置画出来看看，就能一眼看明白社区为什么要动刀子了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph OLD["旧架构：Kubernetes < 1.24"]
        direction LR
        K1["kubelet"] -->|"CRI 调用"| DS["dockershim<br/>（kubelet 内置翻译层）"]
        DS -->|"Docker REST API"| DD["dockerd<br/>（构建 / 网络 / 卷引擎）"]
        DD -->|"gRPC"| C1["containerd"]
        C1 --> S1["containerd-shim"]
        S1 --> R1["runc"]
    end

    subgraph NEW["现代架构：Kubernetes >= 1.24"]
        direction LR
        K2["kubelet"] -->|"CRI gRPC（原生内置）"| C2["containerd<br/>（含 CRI Plugin）"]
        C2 -->|"TTRPC"| S2["containerd-shim-runc-v2"]
        S2 -->|"fork + exec"| R2["runc"]
    end

    classDef kubelet fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef legacy fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef runtime fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class K1,K2 kubelet
    class DS,DD legacy
    class C1,S1,R1,C2,S2,R2 runtime
```

图 1 移除 dockershim 前后 Kubernetes 节点容器运行时调用链对比

如上图所示，旧架构里中间夹着的 `dockershim` 和 `dockerd` 并没有提供任何 Kubernetes 需要的新能力，反而带来了三笔实实在在的运维债务。

第一笔债是双份配置与资源撕裂。在早期节点上，经常出现一种极难排查的故障：`kubelet` 配置的是 `systemd` Cgroups 驱动，而 `dockerd` 默认使用的是 `cgroupfs` 驱动，两套组件对同一个 `/sys/fs/cgroup` 目录各写各的规则，节点压力一大就会出现进程统计失真甚至节点频繁进入 `NotReady` 状态；同时 `dockerd` 自己还会顺带管一套 `docker0` 网桥和镜像清理策略，跟 CNI 插件和 `kubelet` 的 GC 策略互相打架。

第二笔债是更长的调用路径与更脆弱的故障域。原本只需要一次本地 Socket 通信就能完成的容器状态同步，必须经过两次序列化和跨进程跳转，多出来的 `dockerd` 本身还是个包含镜像构建、Swarm 编排、本地卷管理的巨型守护进程，一旦 `dockerd` 自己发生死锁或者重启升级，节点上所有正在跑的容器状态都会跟着失联。

第三笔债是社区无法承受的长期维护包袱。Docker API 每改动一次，`dockershim` 就得在 Kubernetes 主仓库里同步打补丁，而且因为 `dockershim` 只是个翻译层，很多新特性（比如 Cgroups v2 的完整特性、Pod 级自定义资源更新、优雅节点关闭）都要绕过或者等它适配。

于是，Kubernetes 在 2020 年底发布公告预警，并最终在 2022 年 5 月发布的 v1.24 版本中正式彻底删除了 `dockershim` 代码。

需要明确的是，**移除 dockershim 只是删掉了节点上一个多余的翻译层，既没有废掉容器镜像格式，也没有否定开发机上的 Docker 工作流。**

因为镜像格式和运行包格式早已被 OCI 规范彻底统一，你在笔记本上用 `docker build` 构建并推送到仓库的任何镜像，在生产环境直连 `containerd` 或 `CRI-O` 的节点上都可以原封不动地拉取运行——换掉的只是节点上的引擎，而不是燃料。

而在生产节点真正切换到 `containerd` 时，有一份关键配置几乎决定了一半以上的初始化故障是否会发生，那就是 `/etc/containerd/config.toml` 里的 CRI 插件配置块：

```toml
version = 2

[plugins."io.containerd.grpc.v1.cri"]
  sandbox_image = "registry.k8s.io/pause:3.10"

  [plugins."io.containerd.grpc.v1.cri".containerd]
    default_runtime_name = "runc"

    [plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runc]
      runtime_type = "io.containerd.runc.v2"

      [plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runc.options]
        SystemdCgroup = true
```

上面这段配置里有三个字段在真实上线前必须逐项核对：`sandbox_image` 决定了所有 Pod 拉起第一个沙箱容器时去哪里找 `pause` 镜像，在离线内网机房里如果忘了把它改成私有仓库地址，节点上所有 Pod 都会永远卡在 `CreatePodSandBox` 阶段；`runtime_type = "io.containerd.runc.v2"` 声明了默认启用基于 `shim v2` 的垫片模型；而最容易踩坑的是 `SystemdCgroup = true`，它必须和 `kubelet` 配置文件里的 `cgroupDriver: systemd` 保持严格一致，否则两套系统各自按不同的层级路径读写 `/sys/fs/cgroup`，节点在高负载下会出现内存账本打架、甚至在 `kubelet` 启动自检时直接拒绝就绪。

| 组件或工具 | 所处层级 | 通信接口与协议 | 核心工程职责 |
| :--- | :--- | :--- | :--- |
| `kubelet` | 集群节点代理 | CRI gRPC 客户端 | 监听 Pod 变化，调起 `PodSandbox` 与业务容器，汇报节点状态 |
| `containerd` | 高层容器运行时 | CRI gRPC 服务端 / TTRPC | 镜像拉取与 `content` 存储、`OverlayFS` 快照准备、任务生命周期调度 |
| `containerd-shim-runc-v2` | 运行时垫片进程 | TTRPC 服务端 | 脱离 `containerd` 驻留，托管 `PID=1` 容器进程、持有 stdio 管道与退出码 |
| `runc` | 低层 OCI 运行时 | 命令行 + `config.json` | 调用 `clone`、写 Cgroups、`pivot_root` 并 `execve` 启动容器，随后退出 |
| `crictl` | CRI 排障客户端 | CRI gRPC 客户端 | 站在 `kubelet` 视角调试 `k8s.io` 命名空间下的 Pod 沙箱与容器 |
| `ctr` | containerd 原生 CLI | containerd 原生 gRPC | 绕过 CRI 直接观测镜像层、`snapshot`、原生 `container` 与 `task` 对象 |

表 1 现代 Kubernetes 节点容器运行时各层级组件职责与通信协议对照

从上表不难看出，现代容器运行时之所以要拆出这么多层，每一层都在死守一条边界：`kubelet` 只管集群编排与 Pod 状态机，`containerd` 只管镜像、存储快照与节点级任务调度，`shim v2` 只管在宿主机上守住每个运行中容器的父进程席位，而 `runc` 只管把 OCI `config.json` 变成内核里的隔离进程。

## 七跳链路拆解：当 kubelet 拉起一个容器时到底发生了什么

理顺了每一层的职责分工之后，接下来我们钻进一台真实的 Kubernetes 工作节点里，把一个容器从「YAML 提交」到「进程真正跑起来」的全过程一跳一跳拆开来看。

假设你现在往集群里提交了一个最普通的 Nginx Pod。当控制面调度器把这个 Pod 绑定到当前节点后，节点上的 `kubelet` 就会进入控制循环（SyncLoop），按步骤向本地 `/run/containerd/containerd.sock` 发起一系列 CRI gRPC 调用。

这个看似一次性的拉起动作，实际上在底层严格分成两大阶段推进：第一阶段是创建 Pod 沙箱，第二阶段才是创建并启动业务容器。

在第一阶段里，`kubelet` 会先调用 CRI 的 `RunPodSandbox` 接口，要求 `containerd` 为这个 Pod 创建出基础设施容器（即我们在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|为什么我们需要 Pod]] 一文中拆解过的 `pause` 容器）。`containerd` 内置的 CRI 插件收到请求后，会先把 `pause` 镜像的快照挂载好，生成它的 OCI `config.json`，拉起一个 `containerd-shim-runc-v2` 进程，再由该垫片调用 `runc` 把 `pause` 进程跑起来，紧接着触发 CNI 插件为这个沙箱的 Network Namespace 配好虚拟网卡与 Pod IP。

到了第二阶段，沙箱网络和共享命名空间已经全部就绪，`kubelet` 才会开始针对每一个业务容器依次发起 `CreateContainer` 与 `StartContainer` 两次 gRPC 调用。

我们以 `nginx` 业务容器为例，把这中间穿越 `kubelet`、`containerd`、`Snapshotter`、`shim v2`、`runc` 直至 Linux 内核的完整七跳链路画成下面这张时序图，你可以顺着编号逐跳核对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant KL as "kubelet"
    participant CRI as "containerd CRI 插件"
    participant SNP as "OverlayFS Snapshotter"
    participant SHIM as "containerd-shim-runc-v2"
    participant RUNC as "runc"
    participant KERNEL as "Linux 内核"

    KL->>CRI: "1. ImageService.PullImage<br/>（拉取 nginx 镜像层与配置）"
    CRI->>SNP: "2. 解压各只读层并创建可写快照<br/>挂载合成容器 rootfs"
    KL->>CRI: "3. RuntimeService.CreateContainer<br/>（传入 PodSandboxId 与资源限制）"
    CRI->>CRI: "4. 组装 OCI Bundle<br/>写入 config.json（含 ns 路径）"
    CRI->>SHIM: "5. 若沙箱尚未关联 shim 则拉起新进程<br/>TTRPC CreateTask 发送 bundle 路径"
    SHIM->>RUNC: "6. 调用 runc create<br/>创建孤立进程并停在 exec.fifo"
    RUNC->>KERNEL: "clone() + 写 Cgroups + pivot_root()"
    SHIM-->>KL: "CreateContainer 返回容器 ID"
    KL->>CRI: "7. RuntimeService.StartContainer"
    CRI->>SHIM: "TTRPC Start"
    SHIM->>RUNC: "调用 runc start 唤醒阻塞进程"
    RUNC->>KERNEL: "向 exec.fifo 写入信号<br/>容器内 PID=1 execve(/usr/sbin/nginx)"
    Note over RUNC: "runc 自身退出，nginx 由 shim v2 托管"
```

图 2 kubelet 通过 CRI、containerd、shim v2 与 runc 启动业务容器的七跳时序链路

从上图中不难看出，整个流程之所以要把「创建」和「启动」硬生生拆成 `CreateContainer` 和 `StartContainer` 两步，核心原因在于容器运行时与宿主机内核之间需要留出精确的介入窗口。

在 `PullImage` 这一跳里，如果你观察 `containerd` 的本地目录（默认在 `/var/lib/containerd/io.containerd.content.v1.content`），会发现它用内容寻址的方式把镜像的 Manifest、Config JSON 和压缩的 tar 层全都按 SHA256 digest 存成了不可变对象。为了让拉取中的镜像层、刚解开的只读快照不会在创建容器的半途被后台垃圾回收器（GC）误删，`containerd` 内部还专门设计了一套基于 Lease（租约）的元数据保护机制：任何跨多步的资源准备动作都会先在 `boltdb` 数据库（`/var/lib/containerd/io.containerd.metadata.v1.bolt/meta.db`）里申请一条带过期时间的租约，把刚下载的 `content` 对象和活跃 `snapshot` 锁在租约名下，直到容器真正绑定引用之后才释放租约。

随后在 `Snapshotter` 这一跳里，`containerd` 的 OverlayFS 快照器把镜像的每一层解压成只读目录，并在最顶层创建一个属于当前容器的可写层（`upperdir`）和工作目录（`work`），我们在 [[云原生/容器运行时与镜像原理/03 容器镜像与 rootfs——从 chroot、pivot_root 到 OverlayFS 分层机制|容器镜像与 rootfs]] 中讲过的联合挂载视图，正是在这一步替容器准备好的。需要注意的是，这里的快照器也是可插拔的，比如在追求大模型镜像或百 MB 镜像秒级拉起的场景下，可以把默认的 `overlayfs` 快照器切换成支持按需远程读取的 `stargz` 或 `nydus` 快照器，容器还没把完整镜像下载完就已经能启动进程。

紧接着到了第四跳，CRI 插件把来自 `kubelet` 的参数——比如 `memory.max` 配额、CPU 权重、环境变量、挂载卷路径、`seccomp` 策略，以及最关键的「要加入哪个 `pause` 容器的 `/proc/<pid>/ns/net` 路径」——全部翻译进一份标准的 OCI `config.json` 文件里，连同刚才准备好的 `rootfs` 一起放进 `/run/containerd/io.containerd.runtime.v2.task/k8s.io/<container-id>/` 目录。

现在，关键的一步来了。

当 `containerd` 收到构建任务后，它自己绝不会亲自调用 `fork` 去运行容器进程，而是启动（或者复用同一个 Pod 沙箱已有的）`containerd-shim-runc-v2` 进程，并通过轻量级的 TTRPC 协议把刚才那个 OCI Bundle 的目录路径递给 `shim`。

接着 `shim` 会把接力棒交到 `runc` 手里，在 `CreateContainer` 阶段执行 `runc create`，并在 `StartContainer` 阶段执行 `runc start`，最终让 `nginx` 主进程在隔离视图里作为 `PID=1` 开始对外提供服务。

说到这里，我们有必要把异常路径也推演一遍，因为线上排查 `ContainerCreating` 卡死时，知道出错落在哪一跳能为你省下大量猜谜时间。比如，当某个 Pod 一直停在 `CreatePodSandBox` 阶段，在 `kubectl describe pod` 里看到 `Failed to create pod sandbox: rpc error: code = Unknown desc = failed to get sandbox image` 时，说明流程连第一跳 `RunPodSandbox` 里的 `pause` 镜像都没拿到；而如果沙箱已经建好，日志里报错的是 `failed to create containerd task: OCI runtime create failed: container_linux.go: starting container process caused: exec: "/app/server": permission denied`，这就说明前五跳全部正常，镜像快照和 `config.json` 都已生成，`runc create` 也完成了所有 Namespace 隔离，唯独在第七跳 `runc start` 唤醒进程执行 `execve()` 时撞上了镜像内二进制缺少可执行权限，于是 `runc` 退出把错误信息沿 TTRPC 原路回传给了 `kubelet`。

说了这么多流程，现在我们直接登录到一台正在跑 Kubernetes Pod 的宿主机上，敲一条 `systemd-cgls` 和 `ps` 命令，看一看这些进程在操作系统眼里到底呈现出什么样的父子结构。

```bash
$ systemd-cgls -u containerd.service
Unit containerd.service (/system.slice/containerd.service):
└─1248 /usr/bin/containerd

$ ps -eo pid,ppid,comm,args --forest | grep -E "systemd|containerd|pause|nginx"
    1     0 systemd         /sbin/init
 1248     1 containerd      /usr/bin/containerd
18390     1 containerd-shim /usr/bin/containerd-shim-runc-v2 -namespace k8s.io -id 8f4c2a1b9e012 -address /run/containerd/containerd.sock
18422 18390  \_ pause       /pause
18590 18390  \_ nginx       nginx: master process nginx -g daemon off;
18612 18590      \_ nginx   nginx: worker process
```

把目光盯紧上面输出里的第二列 `PPID`（父进程 ID）和第三列进程树缩进，这里面藏着三个在理解现代容器运行时时无论如何都不能看错的真相。

第一个真相是：`containerd`（PID `1248`）与 `containerd-shim-runc-v2`（PID `18390`）之间并不是父子关系。你可以清楚地看到，`containerd-shim-runc-v2` 的 `PPID` 是 `1`（也就是宿主机的 `systemd` 初始化进程），而不是 `1248`。这是因为 `containerd` 在拉起 `shim` 时就刻意把它做成了守护化进程（或者由 `shim` 自身两次 `fork` 脱离原父进程并被收养到 `PID=1` 名下），从而在操作系统进程树上彻底切断了它们之间的直接血缘绑定。

第二个真相是：在这个进程树里，你根本找不到 `runc` 进程的影子。无论你此刻去查多少次 `ps`，`runc` 都已经消失得无影无踪了，真正站在 `pause`（PID `18422`）和 `nginx`（PID `18590`）头顶上充当直接父进程的，是 `18390` 这个 `containerd-shim-runc-v2`。

第三个真相是：同一个 Pod 沙箱里的 `pause` 进程（PID `18422`）和业务进程 `nginx`（PID `18590`），它们的父进程 `PPID` 都是同一个 `18390`。也就是说，在现代 `shim v2` 模型下，同一个 Pod 里的多个容器共享同一个垫片进程，再也不像早年的 Docker 时代那样每个容器都要额外背着一个常驻的垫片了。

## 为什么必须有 containerd-shim-runc-v2：runc 退出后的进程托管与无感升级

看到上面那张干净利落的进程树，你心里很可能会立刻冒出一个更深的问题：既然 `containerd` 自己就已经是个常驻在节点上的守护进程了，为什么不干脆让 `containerd` 直接当容器的父进程，或者直接让 `runc` 留在内存里当父进程，非得在中间再横插一脚，多造出一个 `containerd-shim-runc-v2` 进程出来呢？

要彻底讲明白这个问题，我们可以反过来推演一遍：如果把这层垫片拿掉，让 `runc` 自己扛或者让 `containerd` 直接扛，系统究竟会在哪三个地方立刻崩溃。

我们先看第一种假设：不要 `shim`，直接由低层运行时 `runc` 自己一直运行下去行不行？

答案是不行，因为 `runc` 从出生那一天起，遵循的就是 OCI 规范里「极简、无状态、用完即走」的设计哲学。在容器启动的那一瞬间，`runc` 的最后一步动作是调用 `execve()` 系统调用去加载并执行容器内的业务程序（比如 `/usr/sbin/nginx`）。

我们学过操作系统原理都知道，`execve()` 并不会创建一个新进程，而是直接用新的程序代码覆盖当前进程的内存映像。

这就意味着，一旦业务程序开始运行，原来负责读取 `config.json`、配置 Namespace 和 Cgroups 的 `runc` 控制进程就已经完成历史使命、要么被覆盖替换要么直接退出结束了。如果你强行要求低层运行时在每个容器里再多留一个常驻守护进程来做监控，那不仅让标准化的低层执行器变得极其臃肿，而且每当你升级一次 `runc` 版本时，所有在跑的容器都会跟着卡死在旧二进制上。

再看第二种假设：既然 `runc` 必须用完即走，那直接让它的上级 `containerd` 进程来当所有容器的直接父进程（`PPID`）总可以了吧？

如果真的让 `containerd` 直接做容器进程的父进程，线上运维马上就会撞上三场灾难。

第一场灾难发生在标准输入输出流与伪终端（stdio / PTY）上。当一个容器进程在后台运行时，它的标准输入 `stdin`、标准输出 `stdout` 和标准错误 `stderr` 并不是写向物理屏幕的，而是指向一对命名管道（FIFO）或者伪终端主从设备，好让 `kubelet` 和 `crictl logs` 能够随时采集日志或者通过 `exec -it` 接管交互终端。

根据 POSIX 管道的底层规则，如果持有管道读写另一端的唯一父进程突然退出关闭了文件描述符，容器进程下一次往 `stdout` 打印一行日志时就会直接收到内核送来的 `SIGPIPE` 信号甚至当场崩溃退出。如果管道握在 `containerd` 手里，那么只要 `containerd` 重启一次，全节点几十个容器的日志管道就会瞬间断裂。

第二场灾难发生在退出状态收集与僵尸进程收割上。在 Linux 里，一个子进程退出后不会立刻从内核进程表里消失，它会变成一个僵尸进程（Zombie），死死占着一个进程槽位，一直等到它的父进程调用 `wait()` 或 `waitpid()` 读取它的退出码（`exit_status`）和退出时间之后才会释放。

如果容器进程直接挂在 `containerd` 名下，恰巧在 `containerd` 重启升级的那几秒钟里某个容器 OOM 退出了，它的父进程变成了宿主机 `PID=1` 的 `systemd`，`systemd` 顺手把子进程尸体扫干净却根本不会保存容器退出原因，等 `containerd` 重启回来查账时，这个容器为什么死、退出码是多少已经成了一笔糊涂账。

第三场灾难则是最致命的运维死结：只要 `containerd` 自身需要打安全补丁或升级版本重启，就会迫使节点上所有正在跑的业务容器跟着一起断线或者变成失联孤儿。

而引入一个轻量级、极少需要变更、且脱离 `containerd` 独立存活的垫片进程 `containerd-shim-runc-v2`，一次性就把这三道死结全部解开了。

我们来把 `shim v2` 在宿主机上施展的两项关键内核技巧拆开看清楚。第一项技巧是进程树孤儿托管机制 `PR_SET_CHILD_SUBREAPER`。通常情况下，如果 `runc` 进程在完成 `clone()` 创建容器子进程之后退出，原本它的子进程（也就是容器 `PID=1`）会直接被全系统的老祖宗 `PID=1` `systemd` 收养。为了防止容器进程逃出自己的掌心，`shim` 在拉起 `runc` 之前，先调用了 Linux 特有的 `prctl(PR_SET_CHILD_SUBREAPER, 1)` 系统调用。

这个系统调用的作用就像是在进程树里立了一块「区域养父」牌子：一旦当前进程子树下的任何中间进程（比如 `runc`）提前退出了，那些变成孤儿的后代进程（容器主进程）不会一路漂到最顶层的 `systemd` 那里，而是就近被标记了 `Subreaper` 的 `shim v2` 进程牢牢接管收养。

第二项技巧则是分离的管道持有与状态本地持久化。我们把 `shim v2` 在宿主机上维系的这套结构画成下面这张示意图，你可以看清它和 `containerd` 之间「可断可连」的松耦合关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CTRD["containerd 守护进程<br/>（可随时升级重启）"] <-->|"TTRPC over Unix Socket<br/>状态同步与控制"| SHIM

    subgraph PODSHIM["Pod 级托管域：containerd-shim-runc-v2（Subreaper）"]
        direction TB
        SHIM["shim v2 主进程<br/>（PPID=1，脱离 containerd 存活）"]
        FIFO["FIFO 命名管道 / PTY<br/>stdin / stdout / stderr"]
        STATE["本地退出状态缓存<br/>exit_status / exited_at"]
        SHIM --- FIFO
        SHIM --- STATE
    end

    SHIM -->|"直接父进程 waitpid()"| PAUSE["pause 沙箱进程<br/>（容器 1）"]
    SHIM -->|"直接父进程 waitpid()"| APP["nginx 业务进程<br/>（容器 2）"]
    APP -->|"写日志输出"| FIFO
    FIFO -->|"转存节点日志文件"| LOG["/var/log/pods/.../0.log"]

    classDef ctrd fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef shim fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef proc fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class CTRD ctrd
    class SHIM,FIFO,STATE shim
    class PAUSE,APP,LOG proc
```

图 3 containerd-shim-runc-v2 作为 Subreaper 托管容器进程与 stdio 管道的机制图

如上图所示，**`containerd-shim-runc-v2` 就是每一个运行中 Pod 留在宿主机上的「现场监护人」**，只要这个监护人还守在现场，总部 `containerd` 哪怕停机重启、升级二进制或者重建内存状态，业务容器的进程、日志管道和标准终端都毫发无损。

等到新的 `containerd` 进程重新拉起来之后，它只需要去扫描 `/run/containerd/io.containerd.runtime.v2.task/` 目录下留下的 Socket 路径文件，重新与每一个在场的 `shim v2` 握手接通 TTRPC 连接，就能立刻恢复对节点上所有容器的监控与控制权；就算在 `containerd` 停机的窗口期里恰好有某个容器崩溃了，`shim v2` 也会忠实地调用 `waitpid()` 把退出码和时间戳记下来，等 `containerd` 回来以后原原本本地交账。

我们可以直接在宿主机上翻开 `/run/containerd/io.containerd.runtime.v2.task/k8s.io/` 目录并执行一次 `ss -xp` 检查，亲眼看一看 `containerd` 是怎样找到这些散落在宿主机上的 `shim v2` 进程的：

```bash
$ ls -l /run/containerd/io.containerd.runtime.v2.task/k8s.io/8f4c2a1b9e012.../
total 24
-rw-r--r-- 1 root root   64 Dec 16 14:10 address
-rw-r--r-- 1 root root  482 Dec 16 14:10 config.json
-rw-r--r-- 1 root root    5 Dec 16 14:10 init.pid
-rw-r--r-- 1 root root   86 Dec 16 14:10 options.json
lrwxrwxrwx 1 root root   24 Dec 16 14:10 work -> /var/lib/containerd/...

$ cat /run/containerd/io.containerd.runtime.v2.task/k8s.io/8f4c2a1b9e012.../address
unix:///run/containerd/s/7a8e9f1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b

$ ss -xp | grep containerd/s/
u_str LISTEN 0 4096 /run/containerd/s/7a8e9f1b2c3d4e5f... 98412 * 0 users:(("containerd-shim",pid=18390,fd=3))
```

请仔细观察上面这个 `address` 文件里的内容与 `ss -xp` 的对照输出：每一个运行中的沙箱或独立容器任务目录下，都静静躺着一个记录 TTRPC 监听地址的 `address` 文件和一个记录主进程号的 `init.pid` 文件，而 `containerd-shim-runc-v2` 自身正是监听在 `/run/containerd/s/<sha256-hash>` 这个仅限 root 权限访问的 Unix Domain Socket 文件上。

如果你对容器安全历史有所耳闻，或许会记得著名的 `CVE-2020-15257` 漏洞：早年版本的 `shim` 使用的是以 `@/containerd-shim/...` 开头的抽象 Unix Socket（Abstract Socket），因为它不落地成文件系统路径，不受普通文件权限位管控，导致开启了 `hostNetwork: true` 的恶意容器只要共享了宿主机 Network Namespace 就能直接连上 `shim` 接管宿主机。

而新版 `shim v2` 把它改回落在 `/run/containerd/s/` 目录下的受权限保护路径之后，就算容器共享了宿主机网络栈，没有宿主机文件系统权限也完全摸不到这根通信管道。

不仅如此，把垫片进程做成标准化的 v2 接口还有一层极深的架构红利——它让容器运行时真正具备了「一键替换内核或沙箱底座」的能力。

在 `containerd` 的视角里，`containerd-shim-runc-v2` 只是实现了 `io.containerd.runc.v2` 协议的其中一种插件实现而已；当你把运行时的 `runtime_type` 替换成 `io.containerd.kata.v2`（由 `containerd-shim-kata-v2` 负责启动轻量级 MicroVM）或者 `io.containerd.runsc.v1`（由 `containerd-shim-runsc-v1` 负责拉起 gVisor 用户态内核）时，`containerd` 自身一行代码都不用改，依然通过完全相同的 TTRPC `CreateTask` / `Start` 接口把整只 Pod 托付给对应的垫片。关于 `shim v2` 怎样无缝衔接安全沙箱，我们会在第 06 篇展开对比。

既然提到了 `shim v2`，那你肯定也听过老版本的 `shim v1`（进程名通常叫 `containerd-shim`）。这两代架构之间还有一个极其关键的性能演进值得点透。

在早年的 `shim v1` 时代，架构规定每一个容器都必须对应一个独立的 `containerd-shim` 进程。假如一个 Kubernetes Pod 里包含 1 个 `pause` 沙箱、1 个业务主容器、1 个 Envoy 代理 Sidecar 和 1 个日志采集 Sidecar，那么在节点上光是垫片进程就得起 4 个；如果一台高密度节点上跑了 100 个这样的 Pod，宿主机就要多出 400 个常驻 Go 进程，每个进程白白吃掉十几 MB 内存就是好几个 GB 的纯粹浪费，更别提还会连带拖慢大量并发任务创建时的进程调度。

于是从 `containerd` 1.2 版本引入、并在现代集群成为绝对默认的 Runtime v2（即 `containerd-shim-runc-v2`）直接改变了进程模型：**它允许同 Pod 沙箱与所有业务容器共享同一个垫片进程托管**，同时把原本走笨重 gRPC 的内部通信协议换成了开销极低的 TTRPC（Tiny Transport RPC），单进程就能并发处理多个容器任务，内存与文件描述符开销直接砍掉大半。

当然，任何架构设计都不是没有边界的。你必须清楚一种极端异常场景的代价：在正常情况下升级重启 `containerd` 不会影响容器，但如果在人工误操作或节点极端内存饥饿（OOM）下，有人直接把 `containerd-shim-runc-v2` 进程本身给 `kill -9` 杀掉了，会发生什么？

一旦 `shim v2` 进程被强制杀掉，两件事会立刻发生：第一，它持有的控制台与日志管道彻底关闭，`kubelet` 会立刻失去对该 Pod 容器运行状态和日志的感知（PLEG 报错容器失联或直接判定容器退出）；第二，原本受它托管的业务进程会瞬间失去 Subreaper 监护人而被 `PID=1` 收养，虽说短时间内业务进程本身还在宿主机 Namespace 里苟延残喘地跑着，但任何后续的 `crictl exec`、`crictl logs` 都会失效，而且 `kubelet` 很快就会把它视为异常孤儿容器进行清理重建。因此，生产节点在配置系统级服务监控时，千万不要把 `containerd-shim-runc-v2` 当成可随意杀掉的临时脚本进程。

## 深入 OCI 运行时：runc 的两阶段启动、exec 与 Hook 钩子机制

现在我们把镜头再往下推最后一层，看清站在整条链路末端的低层执行器 `runc` 到底是怎么用系统调用把一个容器捏出来的。

在前文第 2 节的时序图里，你可能已经留意到了一个非常反直觉的操作：`shim v2` 为什么不直接执行一条命令把容器启动起来，非要先调用一次 `runc create`，停顿一下之后，再调用一次 `runc start` 呢？

要解开这个疑问，我们首先得看清 `runc create` 和 `runc start` 之间到底隔着什么物理关卡。

当你执行 `runc create` 时，`runc` 会读取当前目录的 `config.json` 配置，随后走一遍非常精密的多步初始化流程：先创建一个名为 `exec.fifo` 的匿名或命名同步管道，然后通过内部的 C 语言初始化模块 `nsexec`（依托 `libcontainer/nsenter`）依次完成新 Namespace 的创建（或者加入指定路径的已有 Namespace，比如加入 `pause` 容器的 `net` 命名空间），再配置好 Cgroups 路径与资源限额、挂好 `rootfs` 并执行 `pivot_root` 切根、收紧 Capabilities 和 Seccomp 规则。

不过，当这一切沙箱环境全部搭好、容器的 `PID=1` 进程（内部叫作 `runc init` 过渡进程）已经稳稳站在新 Namespace 里面之后，它**并不会立刻执行用户真正的业务二进制程序**，而是停下来，以阻塞模式尝试去打开那个准备好的 `exec.fifo` 管道文件并等待读端或写端信号。

此时，`runc create` 的父控制进程确认子进程已经就位，把容器状态标记为 `created`，然后就先退出返回了。直到上层编排器完成中间衔接动作（比如在创建好 PodSandbox 之后先挂好 CNI 网络、或者执行某些外部注入），再下发 `runc start` 命令。`runc start` 唯一要干的事情极其简单：打开那个 `exec.fifo` 管道写端触发一次握手，唤醒一直在新命名空间里苦苦等待的过渡进程，过渡进程随即调用 `execve()` 把自己替换成 `config.json` 里声明的业务主程序（比如 `/usr/sbin/nginx`），容器状态由此正式进入 `running`。

**把容器生命周期拆成 `create` 和 `start` 两阶段，正是 OCI 规范故意留出来的可编程介入窗口。**

举一个生产中每天都在发生的典型例子你就全明白了。假设你跑起了一个需要用到宿主机 NVIDIA GPU 显卡的 AI 推理容器，或者你需要把 CNI 虚拟网卡塞进一个新建容器的网络命名空间里：如果 `create` 和 `start` 是一步到位的，那么业务进程一启动就开始扫描 `/dev/nvidia0` 设备节点或者绑定网卡 IP，此时 CNI 网线还没插进去、GPU 驱动库还没映射进去，业务进程必定当场报错崩溃。而有了两阶段分离窗口，就可以保证所有设备映射、网络配置和环境变量修补全部在 `execve()` 之前安全落地。

为了让你直观看到 `containerd` 到底给 `runc` 递了什么规格的菜单，我们直接看一份从运行中 Pod 业务容器工作目录里摘出来的精简版 OCI `config.json`（位于 `/run/containerd/io.containerd.runtime.v2.task/k8s.io/<cid>/config.json`）：

```json
{
  "ociVersion": "1.1.0",
  "process": {
    "terminal": false,
    "user": { "uid": 101, "gid": 101 },
    "args": ["nginx", "-g", "daemon off;"],
    "env": ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"],
    "cwd": "/",
    "capabilities": {
      "bounding": ["CAP_NET_BIND_SERVICE", "CAP_CHOWN"],
      "effective": ["CAP_NET_BIND_SERVICE", "CAP_CHOWN"],
      "permitted": ["CAP_NET_BIND_SERVICE", "CAP_CHOWN"]
    },
    "noNewPrivileges": true
  },
  "root": {
    "path": "rootfs",
    "readonly": true
  },
  "linux": {
    "cgroupsPath": "kubepods-burstable-pod8f4c2a1b.slice:cri-containerd:41d9e8a2c3b10",
    "resources": {
      "memory": { "limit": 536870912 },
      "cpu": { "quota": 100000, "period": 100000 }
    },
    "namespaces": [
      { "type": "pid" },
      { "type": "mount" },
      { "type": "ipc", "path": "/proc/18422/ns/ipc" },
      { "type": "uts", "path": "/proc/18422/ns/uts" },
      { "type": "network", "path": "/proc/18422/ns/net" }
    ]
  }
}
```

读懂这份 JSON，你就等于握住了 Kubernetes 节点所有底层行为的源头密码，可以重点盯住里面的三处映射关系。

第一处是 `linux.cgroupsPath`，由于开启了 `SystemdCgroup = true`，`runc` 不会直接去 `mkdir /sys/fs/cgroup/...`，而是把 `slice:prefix:name` 格式的路径交给 systemd D-Bus 接口去创建对应的 `.scope` 单元并写入 `536870912`（即 `512Mi`）内存上限。

第二处是 `root.readonly: true`，这正是 Pod YAML 里配置了 `readOnlyRootFilesystem: true` 的底层实现，要求 `runc` 在 `pivot_root` 之前先将 `rootfs` 重新挂载为只读。

第三处最关键，请你把目光落在 `linux.namespaces` 数组的最后三项上——`pid` 和 `mount` 没有写 `path`，意味着 `runc` 会为当前业务容器创建全新的隔离视图，而 `ipc`、`uts`、`network` 明确指定了 `path: "/proc/18422/ns/..."`，于是 `runc` 就会直接通过 `setns()` 把业务容器嫁接到 `pause` 沙箱进程 `18422` 的现有命名空间之上。

更进一步，为了把这个介入窗口彻底开放给第三方扩展生态（而不必去魔改 `runc` 源码），OCI Runtime 规范在 `config.json` 里设计了一套标准化的生命周期钩子（Lifecycle Hooks）机制。

在最新版的 OCI 规范里，Hook 一共覆盖了六个精确的时间节点，你可以对照下面这张生命周期流转图，把两阶段状态机和六个 Hook 挂载点一次看清。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    INIT["1. runc create 启动<br/>创建 Namespace 与挂载准备"] --> H1["createRuntime Hooks<br/>（宿主机命名空间执行）"]
    H1 --> H2["createContainer Hooks<br/>（容器挂载命名空间执行）"]
    H2 --> FIFO["状态变为 created<br/>进程阻塞在 exec.fifo"]
    FIFO -->|"外部触发 runc start"| H3["startContainer Hooks<br/>（容器内，execve 前最后一步）"]
    H3 --> EXEC["execve() 启动业务主进程<br/>状态变为 running"]
    EXEC --> H4["poststart Hooks<br/>（宿主机，业务进程已运行）"]
    EXEC -->|"业务退出或被 kill"| STOP["状态变为 stopped<br/>runc delete 清理资源"]
    STOP --> H5["poststop Hooks<br/>（宿主机，容器销毁后清理）"]

    classDef state fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef hook fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class INIT,EXEC,STOP state
    class H1,H2,H3,H4,H5 hook
    class FIFO gate
```

图 4 OCI 容器两阶段生命周期状态机与 Hooks 注入窗口流程图

从上图中不难看出，这些 Hook 的配置在 `config.json` 里其实非常朴素，就是一个 JSON 数组，指明要在哪个阶段触发宿主机上的哪个二进制可执行文件以及传入什么参数。

```json
{
  "hooks": {
    "prestart": [
      {
        "path": "/usr/bin/nvidia-container-runtime-hook",
        "args": ["nvidia-container-runtime-hook", "prestart"]
      }
    ],
    "poststop": [
      {
        "path": "/usr/local/bin/cleanup-net-audit",
        "args": ["cleanup-net-audit", "--event", "container-exit"]
      }
    ]
  }
}
```

在这段配置里（其中 `prestart` 是旧版 OCI 规范中最经典的宿主机准备钩子，等价于新版规范按执行视角细化拆出的 `createRuntime`、`createContainer` 和 `startContainer`），当 `runc` 把隔离环境准备好之后，它会自动调用 `/usr/bin/nvidia-container-runtime-hook`，并把包含容器 PID 和 `rootfs` 路径的 JSON 状态通过标准输入 `stdin` 传给这个 Hook 二进制。Hook 进程拿到容器 PID 之后，就能在业务程序还没 `execve()` 启动之前，精准地把宿主机的 `/dev/nvidia0` 设备节点和驱动 `.so` 库文件绑定挂载进容器的 `/proc/<pid>/root` 里面；同理，在容器退出后触发 `poststop` Hook，则可以把预留的临时网络端口或者审计记录安全清理干净。

关于 `runc` 的底层实现，还有两个在原理深潜与容器安全边界中最硬核的底层机制，值得我们顺着源码彻底掀开来看。

第一个机制，解释了一个让无数 Go 开发者百思不得其解的问题：为什么通篇用 Go 语言编写的 `runc`，要在真正干活之前硬着头皮用 C 语言写一段 `nsexec` 构造段来操办命名空间？

原因直接卡在 Go 运行时与 Linux 内核的一条死锁级冲突上。任何一个 Go 程序甚至还没走到业务 `main()` 函数的第一行，Go 运行时引导汇编（`rt0_go` 与 `runtime.schedinit`）就已经在后台提前拉起了多个操作系统原生线程（用于调度 Goroutine、运行 `sysmon` 监控以及并行垃圾回收），把整个进程变成了多线程进程。

偏偏 Linux 内核（`kernel/nsproxy.c` 与 `kernel/user_namespace.c`）对系统调用立下了一条铁律：多线程进程调用 `setns()` 加入 User Namespace 或 Mount Namespace 时会直接校验 `current_is_single_threaded()`，一旦发现进程名下有不止一个线程，内核就会毫不留情地返回 `EINVAL` 错误；更麻烦的是，`setns(CLONE_NEWPID)` 并不会把当前正在执行的线程塞进目标 PID Namespace，它只对随后再 `fork()` 或 `clone()` 出来的子进程生效。

为了绕开 Go 运行时的这个先天限制，`runc` 把初始化代码拆成了 C 与 Go 两截，直接利用 GCC 的 `__attribute__((constructor))` 属性把 `libcontainer/nsenter/nsexec.c` 里的 `nsexec()` 函数注册进 ELF 可执行文件的 `.init_array` 初始化段里。每当操作系统动态链接器加载 `runc` 二进制时，会在 Go 运行时起跑线之前抢先以绝对单线程状态跑完 `nsexec()`——如果进程检测到环境变量里没有 `_LIBCONTAINER_INITPIPE`（说明只是普通的 `runc create` 或 `runc list` 命令），它立刻安静返回让 Go 正常干活；而如果是被内部拉起的 `runc init` 过渡进程，`nsexec()` 就会从管道读取 Netlink 编码的命名空间配置，上演一场精密的「三阶段 `clone()` 接力跳」：

```c
/* 简化自 runc libcontainer/nsenter/nsexec.c 核心三阶段跳转逻辑 */
__attribute__((constructor)) void nsexec(void) {
    int pipenum = initpipe();          // 读取 _LIBCONTAINER_INITPIPE；非 init 进程直接 return
    if (pipenum == -1) return;

    /* Stage-0（单线程父进程）：解析配置并创建同步 socketpair，clone 出 Stage-1 */
    stage1_pid = clone_parent(&sync_child_pipe, CLONE_NEWUSER | ...);
    /* Stage-1（新 User Namespace 内）：发 SYNC_USERMAP_PLS 请求宿主机父进程写 uid_map/gid_map，
       收到 SYNC_USERMAP_ACK 后 setns() 加入 mnt/net/ipc/uts/cgroup，再 clone 出 Stage-2 */
    stage2_pid = clone_parent(&sync_grandchild_pipe, CLONE_NEWPID | CLONE_PARENT);
    /* Stage-2（已身处目标 PID=1 与全部目标 Namespace 中）：向 Stage-0 回报 PID 后返回，
       正式把控制权交给 Go main() -> runc init 执行 pivot_root、Seccomp 与阻塞 exec.fifo */
}
```

请对照上面伪代码里的 Stage-0、Stage-1 与 Stage-2 走一遍接力流程：之所以非要跳三步而不能一步 `clone()` 到位，是因为新建 User Namespace 后，`Stage-1` 在自己名空间里初始还没有建立 UID/GID 映射，必须先暂停并通过 `SYNC_USERMAP_PLS` 通知宿主机上的特权 Go 父进程往 `/proc/<stage1-pid>/uid_map` 和 `gid_map` 里写好映射关系（非特权 UserNS 自己无权越权映射宿主机 UID）。

拿到 `SYNC_USERMAP_ACK` 确认后，`Stage-1` 再调用 `setns()` 加入除 PID 以外的 `mnt`、`net`、`ipc`、`uts`、`cgroup` 命名空间，然后带着 `CLONE_NEWPID | CLONE_PARENT` 标志 `clone()` 出 `Stage-2`——加上 `CLONE_PARENT` 是为了让 `Stage-2` 直接认 `Stage-0`（乃至外层的 `shim`）做父进程，从而让 `Stage-0` 和 `Stage-1` 在完成使命后立刻退出，把既已是容器内部 `PID=1`、又置身完整隔离笼子里的 `Stage-2` 干干净净地交给 Go `runc init` 去执行 `pivot_root`、收紧 Capabilities 与 Seccomp 并阻塞在 `exec.fifo` 上。

**`nsexec.c` 抢在 Go 运行时起多线程前以单线程跑完三阶段 `clone()`，从根本上绕开了内核对 `setns()` 的限制。**

你甚至可以直接在宿主机上借助 `runc list` 或查看 `/run/containerd/runc/k8s.io/<cid>/state.json` 来观察 `runc` 记录的即时状态快照：

```bash
$ runc --root /run/containerd/runc/k8s.io list
ID                                                                 PID         STATUS      BUNDLE                                                                CREATED
41d9e8a2c3b109c722f3a81e7c0a9d312881a0e92341b2e37d8f0c11a2b3c4d5   18590       running     /run/containerd/io.containerd.runtime.v2.task/k8s.io/41d9e8a2c3b10...   2026-12-16T06:10:12.481Z
```

从上面这行输出可以看到，当指定了 `containerd` 使用的 `--root /run/containerd/runc/k8s.io` 状态目录之后，哪怕你绕开 `crictl` 和 `containerd`，直接用低层工具 `runc` 也能看到每个正在运行的容器 ID、它在宿主机上的真实 `PID`、所处的生命周期状态（`created`、`running` 或 `stopped`）以及对应 `config.json` 所在的 Bundle 根目录。一旦容器意外停留在 `created` 状态迟迟没有变成 `running`，几乎可以断定是 `runc create` 到 `runc start` 之间的某个 `prestart` Hook 或者 CNI 配网环节卡住了。

第二个机制，则直接关系到线上高频使用的 `runc exec` 命令，以及曾经震动整个云原生社区的宿主逃逸漏洞 `CVE-2019-5736`。

当你通过 `kubectl exec` 或 `crictl exec` 钻进一个已经跑起来的容器时，底层由 `shim v2` 重新拉起一次 `runc exec` 进程，通过 `nsexec` 的 `setns()` 系统调用一脚踏进目标容器现有的全部命名空间和 Cgroups 切片里，随后执行 `execve("/bin/sh")` 把排查终端交给你。

但正是这个「宿主机二进制临时踏入不可信容器命名空间」的瞬间，暴露出一条极其危险的反向通路：在 `CVE-2019-5736` 被修复之前，当 `runc` 刚把自己的进程视图切入容器内部（或者启动一个入口脚本被恶意替换为 `#!/proc/self/exe` 的镜像）时，容器内部进程透过 `/proc/<runc-pid>/exe` 这条内核符号链接，看到并能触及的竟然还是宿主机磁盘上的 `/usr/bin/runc` 文件 inode。

虽然在 `runc` 正在运行的那零点几毫秒里，Linux 内核会用 `ETXTBSY` 报错拦住所有修改正在执行二进制的企图，但只要容器内持有 root 身份的恶意进程先用 `O_PATH` 标志打开 `/proc/<runc-pid>/exe` 攥住这个宿主机文件句柄，紧接着死盯到 `runc` 完成 `execve` 跳出自身镜像的那一瞬间（内核撤销 `ETXTBSY` 写锁），再立刻通过 `/proc/self/fd/<fd>` 以 `O_WRONLY | O_TRUNC` 打开句柄覆写恶意载荷，宿主机上的 `/usr/bin/runc` 就被替换掉了——下一次运维在宿主机拉起任何一个正常容器，都会直接以宿主机最高权限执行攻击者的代码。

为了从内核机理上永久堵死这条逃逸通道，现代 `runc` 在 `nsexec.c` 里引入了基于 Linux `memfd_create` 密封机制的 `ensure_cloned_binary()` 防御链路：

1. 在 `runc` 踏入任何容器命名空间之前，先检查当前自身是否已经运行在内存克隆体上；如果不是，立即调用 `memfd_create("runc_cloned", MFD_CLOEXEC | MFD_ALLOW_SEALING)` 在内核纯内存中开辟一块宿主机磁盘上根本不存在的匿名临时文件（在不支持 `memfd_create` 的极老内核上则退回私密未链接的 `tmpfs` 文件）。
2. 把整个 `/proc/self/exe` 的二进制内容完整拷贝进这枚 `memfd` 文件描述符。
3. 紧接着调用 `fcntl(memfd, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE | F_SEAL_SEAL)` 给这块内存文件打上四重永久内核密封印章——一旦 `F_SEAL_WRITE` 与 `F_SEAL_SEAL` 生效，Linux 内核就会保证哪怕宿主机真 root 也永远无法修改内容、截断长度或撕掉印章，任何写入都会立刻吃下 `EPERM` 拒绝错误。
4. 最后调用 `fexecve(memfd, ...)` 从这块密封的只读内存镜像重新加载并执行自己，再进入后续的 `nsexec` 命名空间切换流程。

**`runc` 用 `memfd_create` 配合 `F_SEAL_WRITE` 把自身锁进不可变内存副本，切断了容器反写宿主机二进制的通道。**就算恶意容器拿到 `/proc/<runc-pid>/exe`，它摸到的也只是一块被内核永久写保护的匿名内存页 `memfd:runc_cloned`，而宿主机磁盘上的 `/usr/bin/runc` 自始至终压根没有暴露进容器视野。至于近年来同样发生在跨边界交接瞬间的目录句柄泄漏漏洞 `CVE-2024-21626`，其核心攻防同样围绕内部文件描述符与 `O_CLOEXEC` 标志展开，我们会在本专栏第 06 篇继续深入剖析。

## 交互流量的完整链路：CRI Streaming、FIFO 管道与 WebSocket 演进

讲透了容器从拉起到 `runc` 落定沙箱的全套控制逻辑后，还有一条每天都在被运维和开发者高频触发、却经常被当成黑盒的运行期流量路径必须补齐：当你在笔记本终端敲下 `kubectl exec -it`、`kubectl logs -f` 或者 `kubectl port-forward` 时，键盘敲击的字符和容器里吐出的字节流，到底是怎么穿过集群重重组件送到宿主机容器里的？

在前面第 1 节展示 CRI protobuf 定义时，不知道你有没有留意过一组看似重复、实则含义截然不同的接口：`ExecSync` 与 `Exec`。对于探针检测这种几百毫秒就结束的短命令，kubelet 直接调用阻塞式的 `ExecSync` gRPC 把标准输出打包回传就行了；但对于能持续跑几十分钟的交互式终端 `kubectl exec -it`、`attach` 和 `port-forward`，如果让 `kubelet` 和 `containerd` 把几百 MB 的终端数据流全塞进控制面 gRPC 里长期占线转发，很快就会拖垮控制通道本身。

于是，CRI 在架构设计上刻意把「控制指令」和「交互字节流」拆成了两条路：**CRI 控制接口从不直接搬运交互字节流，而是通过一次性定向地址把流量引导至流式服务器与命名管道。**

让我们沿着一次真实敲下的 `kubectl exec -it nginx-pod -- /bin/sh`，从最左端的命令行一路追踪到最右端容器里的 Shell 进程：

1. 客户端发起协议升级请求：`kubectl` 向 `kube-apiserver` 发送带升级头的请求（`POST /api/v1/namespaces/default/pods/nginx-pod/exec?stdin=true&stdout=true&tty=true&command=%2Fbin%2Fsh`）。
2. 控制面校验并转发至节点：`kube-apiserver` 校验 RBAC 对 `pods/exec` 子资源的权限，查出该 Pod 所在节点 IP 后，携带 `apiserver-kubelet-client.crt` 证书向目标节点 `kubelet` 的 HTTPS `10250` 端口（`/exec/...`）发起代理升级连接。
3. `kubelet` 向 CRI 索要一次性重定向地址：`kubelet` 收到请求后，通过本地 Unix Socket `/run/containerd/containerd.sock` 调用 `RuntimeService.Exec(ExecRequest)`。需要注意这里的关键反转：`containerd` 收到这次 gRPC 调用时并不会立刻去拉起 `runc exec`，而是由其内置的 CRI Streaming Server 生成一枚随机单次有效 Token 并缓存本次 exec 参数，随即把一个本机环回地址 `http://127.0.0.1:<port>/exec/<token>` 作为 `ExecResponse.url` 返回给 `kubelet`。
4. 节点建立流式代理桥接：`kubelet` 内部的 streaming proxy 模块拿到这个单次 URL 后，向上承接 `kube-apiserver` 过来的多路复用升级连接，向下直接拨号连接 `containerd` CRI Streaming Server 暴露的本地端口，将流式帧透向后端。
5. 创建 FIFO/PTY 并调用 `shim v2` `ExecProcess`：只有当客户端真实连上 `/exec/<token>` 的那一刻，`containerd` 才会正式动手——在 `/run/containerd/fifo/<random>/` 下创建一对命名管道（如果 `tty=true`，则分配一组伪终端 PTY 主从设备），接着通过 TTRPC 向该 Pod 所属的 `containerd-shim-runc-v2` 发起 `ExecProcess` 调用，把 `exec_id`、待执行命令及管道路径一并递过去。
6. `shim v2` 拉起 `runc exec` 绑定标准输入输出：`shim v2` 打开这些 FIFO 或 PTY 句柄后拉起 `runc exec`，通过前文刚拆解过的 `nsexec` 进入目标容器全部命名空间并 `execve("/bin/sh")`，把 Shell 进程的标准输入、输出和错误描述符死死接在管道另一端。从此，你敲的每一个键都经由 `kube-apiserver` → `kubelet` → CRI Streaming Server → FIFO/PTY 源源不断流进容器内。

讲完 `exec` 之后，顺手把另外两个极易混淆的流式命令一起对个焦，你会立刻看清三者的底层分野：

- `kubectl port-forward` 走的前四步与 `exec` 如出一辙（`kube-apiserver` → `kubelet :10250/portForward` → CRI `PortForward` → Streaming Server URL），只是到了第 5 步，`containerd` 无需调用 `shim` 的 `ExecProcess` 去起新进程，而是直接在宿主机侧切换进入该 Pod `pause` 沙箱的 `/proc/<sandbox-pid>/ns/net` 网络命名空间，主动向 Pod 内部的 `127.0.0.1:<targetPort>` 发起 TCP 连接，把两端字节流在隧道里双向转发。
- 而最常用的 `kubectl logs` 则走了一条完全绕开 `containerd` 与 CRI Streaming 的旁路：容器运行期间，业务进程写向 `stdout`/`stderr` 的每一行内容都会被 `shim v2` 握在手里的 FIFO 管道实时收下，按 CRI 标准日志格式（`<RFC3339Nano 时间戳> stdout|stderr P|F <日志正文>`）连续写进宿主机磁盘文件 `/var/log/pods/<ns>_<pod>_<uid>/<container>/0.log`。当你执行 `kubectl logs` 时，`kube-apiserver` 请求 `kubelet` 的 `:10250/containerLogs/...` 接口，`kubelet` 直接去读本地磁盘上的这份 `.log` 文件吐回去就完事了，根本不需要惊动 `containerd` 或 `shim v2`（正因为如此，即使 `containerd` 短暂重启甚至某个容器已经退出，只要文件没被轮转删除，日志依然稳稳读得出来）。

为了让你把 `kubectl exec` 穿越 CRI Streaming Server 与 `ExecProcess` 管道的多跳交互，以及 `kubectl logs` 直读磁盘日志的两条路径一次看清，我画了一张端到端流向对照图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    CLI["kubectl 客户端"] -->|"TLS HTTP Upgrade / 请求"| API["kube-apiserver"]
    API -->|"10250/exec 或 portForward"| KL["kubelet 流式代理"]
    KL -->|"1. CRI Exec() gRPC"| CRI["containerd CRI 插件"]
    CRI -->|"2. 返回一次性 URL<br/>127.0.0.1:port/exec/token"| KL
    KL <-->|"3. WebSocket / SPDY 字节流"| STR["containerd CRI Streaming Server"]
    STR -->|"4. TTRPC ExecProcess<br/>绑定命名管道 FIFO / PTY"| SHIM["containerd-shim-runc-v2"]
    SHIM -->|"5. runc exec setns()"| SH["容器内 /bin/sh 进程"]

    SH -.->|"stdout/stderr 持续写入"| LOG["宿主机 /var/log/pods/.../0.log"]
    API -->|"10250/containerLogs<br/>直接读取本地磁盘文件"| LOG

    classDef client fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef stream fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef disk fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class CLI,API,KL client
    class CRI,STR stream
    class SHIM,SH ctrl
    class LOG disk
```

图 5 kubectl exec 经由 CRI Streaming Server 与 shim v2 ExecProcess 管道交互，及 logs 直读磁盘路径对照

从上图中不难看出，`kubelet` 和 `containerd` 之间那条交互通道承载着 `stdin`、`stdout`、`stderr`、`error` 和窗口 `resize` 好几路并发数据流。为了把这么多路逻辑通道塞进一条 HTTP 长连接里，Kubernetes 在过去长达十年里一直依赖一种叫 SPDY/3.1（`Upgrade: SPDY/3.1`）的流复用协议。

然而 SPDY 在生产现场留下了一笔非常沉重的历史包袱。早在 2015 年之后，Google 与 IETF 就已全面废弃 SPDY 并转向 HTTP/2，整个云原生社区长期只能靠硬扛着一份不再维护的 `moby/spdystream` 分支修修补补。

更致命的是，企业生产环境里常见的七层反向代理、Ingress Nginx、Envoy 网关以及各类安全 WAF 防火墙普遍不认识甚至直接拦截非标准的 `SPDY/3.1` 协议升级头，导致 `kubectl exec` 或浏览器 Web Terminal 在跨代理访问集群时频繁抛出 `502` 或 `unable to upgrade connection`。

为了彻底拔掉这颗老旧协议毒瘤，Kubernetes 社区推进了重磅提案 KEP-4006（Transition from SPDY to WebSockets），在 v1.29 引入 Alpha、v1.30 进入 Beta，并在 v1.31 起在 `exec`/`attach` 等场景逐步转为默认 GA 能力。

KEP-4006 选择把外部传输通道统一切换到全球所有七层代理和现代浏览器天然放行的标准 RFC 6455 WebSocket 协议（协商子协议 `v5.channel.k8s.io`）。

在每个 WebSocket 二进制数据帧的头部，协议只用短短 `1` 个字节的通道前缀就清晰切分出各路逻辑流：`0` 代表 `stdin`、`1` 代表 `stdout`、`2` 代表 `stderr`、`3` 代表 `error` 异常通道、`4` 代表终端窗口 `resize` 事件、`255` 代表关闭指定通道——既保住了多路并发的优雅语义，又无需再在底层硬塞一套过时的 SPDY 协议栈。而在新老版本混跑的过渡期里，`kube-apiserver` 与 `kubelet` 还内置了透明的 WebSocket-to-SPDY 翻译桥接器，让新版 `kubectl` 即使连向仍在使用老式流式实现的组件时也能平滑兼容。

## 生产节点排障实战：crictl、ctr 与 nerdctl 的边界与实操

讲透了底层所有的架构与进程链路之后，最后我们把目光落回到一台移除 `dockershim` 后的真实 Kubernetes 生产节点上。

过去很多运维工程师在节点上排查容器问题时，早就习惯了闭着眼睛敲 `docker ps`、`docker inspect` 和 `docker logs`。可当你登录到一套现代 `containerd` 节点后，这些老命令已经彻底失效了，取而代之的是三个看起来很像、但定位完全不同的工具：`crictl`、`ctr` 和 `nerdctl`。

如果没搞清它们分别站在哪一层接口上说话，日常排障时最常踩的坑就是「明明 Pod 在集群里跑得好好的，我用工具在节点上查却显示一台容器都没有」。

首先看定位最正统的 `crictl`：它是专门为 Kubernetes CRI 接口打造的官方诊断客户端，模拟的完全是 `kubelet` 的视角。

为了让它免去每次输入长长的 Socket 参数，通常生产节点都会在 `/etc/crictl.yaml` 里预先写好如下这份指向本地 `containerd` 的配置文件：

```yaml
runtime-endpoint: unix:///run/containerd/containerd.sock
image-endpoint: unix:///run/containerd/containerd.sock
timeout: 10
debug: false
```

配好之后，我们就可以直接站在 CRI 的语义下去看当前节点上跑着哪些 Pod 沙箱和容器，甚至直接抓取沙箱的详细状态与进程 PID：

```bash
$ crictl pods --name order-api
POD ID              CREATED             STATE               NAME                 NAMESPACE           ATTEMPT
8f4c2a1b9e012       12 minutes ago      Ready               order-api-7c9d4      prod                0

$ crictl ps --pod 8f4c2a1b9e012
CONTAINER           IMAGE               CREATED             STATE               NAME                ATTEMPT
41d9e8a2c3b10       nginx:1.27          12 minutes ago      Running             nginx-app           0

$ crictl inspectp 8f4c2a1b9e012 | grep -E '"pid":|"ip":'
    "pid": 18422,
        "ip": "10.244.1.18"
```

从上面输出里可以看到，`crictl pods` 列出了 `PodSandbox`（即 `pause` 沙箱），`crictl ps` 列出了沙箱里面的业务容器，而 `crictl inspectp` 不仅能直接给出沙箱进程在宿主机上的真实 `PID`（`18422`），还能直接核对 CNI 给它分配的 Pod IP（`10.244.1.18`）。在排查 Pod 为什么一直卡在 `ContainerCreating` 或者 `Init` 失败时，用 `crictl ps -a` 配合 `crictl logs <container-id>` 和 `crictl inspect` 往往比等 `kubelet` 上报事件快得多。

不过，`crictl` 也有一条死边界：它只认 CRI 协议里的对象，既看不到 `containerd` 底层具体的 `OverlayFS` 挂载层，也绝对不提供任何镜像构建或运行非 Pod 单体容器的能力。而且，如果你发现某个节点上 `crictl ps` 报错连不上，第一反应就是检查 `/run/containerd/containerd.sock` 权限或者 `/etc/containerd/config.toml` 里是否不小心禁用了 `cri` 插件。

这时候，如果你想直接绕过 CRI 这一层抽象，去透视 `containerd` 内部到底存了哪些原始资源对象，就轮到第二个工具 `ctr` 登场了。

`ctr` 是 `containerd` 官方自带的底层原生调试工具，它直接调用 `containerd` 的原生 gRPC 接口，因此能够直接看见被 CRI 隐藏起来的四大核心存储对象：Images（镜像索引）、Containers（容器静态元数据）、Tasks（正在运行的活进程任务与 PID）、Snapshots（OverlayFS 的只读层与可写层挂载目录）。

使用 `ctr` 时有一个百分之九十的新手都会踩的铁坑：必须显式带上 `-n k8s.io`（命名空间参数）。因为 `containerd` 支持多租户命名空间隔离，Kubernetes 建出来的所有沙箱和容器全都放在 `k8s.io` 命名空间里，而 `ctr` 默认去查的是 `default` 命名空间，如果你直接敲 `ctr containers ls`，它只会给你返回一个空表。

```bash
$ ctr -n k8s.io containers ls | head -n 4
CONTAINER                                                           IMAGE                                                  RUNTIME
41d9e8a2c3b109c722f3a81e7c0a9d312881a0e92341b2e37d8f0c11a2b3c4d5    docker.io/library/nginx:1.27                           io.containerd.runc.v2
8f4c2a1b9e01266a1d880134f23e1a9d00112233445566778899aabbccddeeff    registry.k8s.io/pause:3.10                             io.containerd.runc.v2

$ ctr -n k8s.io tasks ls | head -n 4
TASK                                                                PID      STATUS
41d9e8a2c3b109c722f3a81e7c0a9d312881a0e92341b2e37d8f0c11a2b3c4d5    18590    RUNNING
8f4c2a1b9e01266a1d880134f23e1a9d00112233445566778899aabbccddeeff    18422    RUNNING

$ ctr -n k8s.io snapshots info 41d9e8a2c3b109c722f3a81e7c0a9d312881a0e92341b2e37d8f0c11a2b3c4d5
{
    "Name": "41d9e8a2c3b109c722f3a81e7c0a9d312881a0e92341b2e37d8f0c11a2b3c4d5",
    "Parent": "sha256:9c8a7b6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a",
    "Kind": "Active"
}
```

请仔细观察上面输出里 `containers` 和 `tasks` 拆成两张表的深意：在 `containerd` 的内部模型里，`container` 只代表一份静态的资源声明和挂载配置，而 `task` 才真正对应宿主机上的 `shim v2` 活体进程与内核里跑着的 `PID`。在真实排障时，如果你看到一个 ID 出现在 `ctr -n k8s.io containers ls` 里，却死活找不到对应的 `task`，那通常说明这个容器刚刚退出或者底层 `shim` 进程挂了还没被 `kubelet` 垃圾回收掉；反之如果发现一个 `task` 状态长期卡在 `STOPPED` 或 `PAUSED` 删不掉，往往就需要排查是不是磁盘 I/O 卡死或者某个内核挂载点出现了 D 状态（不可中断睡眠）阻塞。

这里再补充一个高频的磁盘爆满排障实战。在线上节点遇到 `/var/lib/containerd` 分区使用率飙升到 90% 以上、怀疑有历史僵尸镜像或未清理的 OverlayFS 快照占满硬盘时，很多同学的第一反应是想直接敲 `rm -rf` 删目录——这是绝对禁止的危险操作。

因为 `containerd` 的 `content`、`snapshots` 和 `meta.db` 数据库之间维持着严格的引用计数关系，一旦从外部直接强行删除文件系统目录，就会导致整个节点出现元数据悬空、`OverlayFS` 挂载失败甚至现有运行中容器无法停止。正确的线上排查和清理链路应当像下面这样自上而下推进：

```bash
$ ctr -n k8s.io images ls | wc -l
84

$ crictl rmi --prune
Deleted: sha256:4a5b6c7d8e9f0123456789abcdef...

$ ctr -n k8s.io snapshots usage -b | sort -k2 -nr | head -n 5
KEY                                                                SIZE       INODES
sha256:9c8a7b6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e    1842319360 28412
41d9e8a2c3b109c722f3a81e7c0a9d312881a0e92341b2e37d8f0c11a2b3c4d5   428195840  1924

$ ctr -n k8s.io leases ls
ID                                                                 CREATED
k8s.io-001                                                         2026-12-16T06:05:11Z
```

从上面的排查输出可以看到，`crictl rmi --prune` 会优先走标准 CRI 接口安全回收已经没有任何容器引用的悬空镜像；如果回收之后磁盘空间依然没降下来，就可以接着用 `ctr -n k8s.io snapshots usage` 按占用字节数倒序揪出真正吃掉空间的活跃容器可写层（比如某个应用不断往容器内写临时文件却没挂载持久化卷），同时还能用 `ctr -n k8s.io leases ls` 检查是否存在异常未释放的租约卡住了 `containerd` 后台的自动垃圾回收循环。

最后一个工具 `nerdctl`，则是 `containerd` 社区为了照顾 Docker 用户的肌肉记忆专门开发的兼容 CLI，它在命令风格上几乎完全复刻了 `docker run`、`docker build`（底层直接对接 BuildKit）、`docker compose` 以及 `docker ps`。

但它和 `crictl` 之间同样有一道明确的楚河汉界：`nerdctl` 默认操作的是 `default` 命名空间，主要适合你在非 Kubernetes 宿主机上直接用 `containerd` 跑单机容器或构建镜像。哪怕你加上 `-n k8s.io` 去列出了节点上正在跑的容器，也千万不要用 `nerdctl rm` 去直接强行删掉属于 `kubelet` 管理的容器，否则会破坏 `kubelet` 内部缓存状态与 CNI IPAM 租约回收，引发孤儿网卡泄露或 IP 地址耗尽。

记住一条极简的生产排障口诀就能应付绝大多数情况：排查 Kubernetes Pod 启停、拉镜像、查日志和进容器，优先用 `crictl`；需要深挖 OverlayFS 挂载泄漏、孤儿 `task` 卡死、或者检查 `containerd` 内部租约和镜像层校验，切到 `ctr -n k8s.io`；而如果在没有任何编排器的节点上临时起一个工具镜像或者做本地镜像构建，用 `nerdctl` 才最顺手。

## 总结

在今天这篇文章中，我为你详细讲解了现代容器运行时的完整架构演进、进程模型与流式交互通道，串起了从编排侧的 `kubelet` 到 Linux 内核之间最关键的一段执行链路。

回顾整条推演主线，我们先从 Kubernetes v1.24 移除 `dockershim` 的历史决策出发，看清了 CRI gRPC 接口如何把节点层从庞大的 `dockerd` 引擎中解耦出来，让 `kubelet` 得以下沉直连 `containerd`；接着一步步拆解了容器启动的七跳链路，并用真实的进程树证明了 `containerd-shim-runc-v2` 与 `containerd` 脱离父子关系、通过 `PR_SET_CHILD_SUBREAPER` 收养容器进程并持有 stdio 管道的底层原理——正是这个「现场监护人」，才让我们得以在不打断线上业务容器的前提下实现 `containerd` 的无感重启升级。

随后我们钻进了低层执行器 `runc` 的两阶段 `create` 与 `start` 机制、OCI Hooks 的拦截窗口，拆穿了 `libcontainer/nsenter/nsexec.c` 借助 C `__attribute__((constructor))` 以单线程执行三阶段 `clone()` 绕开 Go 多线程限制的秘密，也走通了 `CVE-2019-5736` 如何通过 `memfd_create` 密封二进制从内核源头堵死逃逸。

紧接着，我们顺着 `kubectl exec`、`port-forward` 与 `logs` 还原了 CRI Streaming Server 到 `shim v2` `ExecProcess` 命名管道的完整字节流路径，看清了 KEP-4006 用 WebSocket 取代老旧 SPDY 协议的原因，最后落到了 `crictl`、`ctr` 与 `nerdctl` 三大工具的实战排障分工上。

**理解了 CRI、`containerd`、`shim v2` 和 `runc` 这四层各自的边界，你在节点上看到的就不再是一串杂乱无章的守护进程，而是一条职责清晰、每层都能独立替换和独立排障的标准化流水线。**

不过，顺着 `runc create` 与 `runc start` 之间留出的那段介入窗口往下看，我们已经多次提到 CNI 会在业务进程运行之前为 PodSandbox 配通网络。那么，当容器进程在自己隔离的 Network Namespace 里真正跑起来之后，数据报文到底是怎么通过 `veth pair`、`cni0` 网桥以及 `iptables NAT` 走出宿主机、又是怎样精准回到容器里的呢？在下一篇文章中，我们将离开进程与挂载视图，深入剖析单机容器网络的数据面原理与徒手组网实战。

## 参考资料

1. Kubernetes Official Blog, *Don't Panic: Kubernetes and Docker* (2020) & *Updated: Dockershim Removal FAQ* (2022): https://kubernetes.io/blog/2020/12/02/dont-panic-kubernetes-and-docker/
2. Kubernetes CRI API Specification (`pkg/apis/runtime/v1/api.proto`): https://github.com/kubernetes/cri-api
3. Kubernetes Enhancement Proposal KEP-4006, *Transition from SPDY to WebSockets*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/4006-transition-from-spdy-to-websockets
4. containerd Architecture & Runtime v2 (Shim v2) Design Documentation: https://github.com/containerd/containerd/blob/main/runtime/v2/README.md
5. Open Container Initiative (OCI), *Runtime Specification (config.json & Lifecycle Hooks)*: https://github.com/opencontainers/runtime-spec/blob/main/config.md
6. Open Container Initiative, *runc Source Code (`libcontainer/nsenter/nsexec.c` & `ensure_cloned_binary` for CVE-2019-5736)*: https://github.com/opencontainers/runc
7. Kubernetes Documentation, *Debugging Kubernetes nodes with crictl*: https://kubernetes.io/docs/tasks/debug/debug-cluster/crictl/
8. Michael Kerrisk, *Linux Programmer's Manual: `prctl(2)`, `setns(2)`, `memfd_create(2)`*: https://man7.org/linux/man-pages/man2/memfd_create.2.html
