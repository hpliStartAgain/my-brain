---
title: "04 GPU 调度——Device Plugin、MIG 与共享方案"
date: 2026-12-16
tags: [GPU, Kubernetes, 调度, 云原生]
keywords: [Device Plugin, 扩展资源, MIG, 时间片共享, MPS, HAMi, GetPreferredAllocation, Topology Manager, DRA, ResourceSlice]
aliases: [GPU 调度, Device Plugin, GPU 共享方案, MIG 切分]
---

# 04 GPU 调度——Device Plugin、MIG 与共享方案

**摘要：**

当一台裸金属节点装完驱动、容器运行时并由 GPU Operator 拉起基础组件之后，下一道工程关卡就是回答：一张物理 GPU 在 Kubernetes 集群里究竟怎样被识别成一种可调度资源，又怎样在隔离强度与卡时利用率之间做出合理的切分取舍。本文沿着「Device Plugin 三段式交接 → 扩展资源硬约束 → 四类共享方案与 MPS 隔离光谱 → MIG 硬件切分代价 → 从节点标签、拓扑插件到 DRA 动态资源分配 → 抢占代价与决策路径」这条主线展开。文章先拆解 `ListAndWatch`、`Allocate` 与 `GetPreferredAllocation` 的职责边界，讲清为什么 `kube-scheduler` 只数整数、看不见卡型与 NVLink 拓扑，以及插件失联、checkpoint 丢失、版本不匹配、混装误选和坏卡标记等五种视图失配情形；随后结合真实配置与环境变量对比整卡独占、MIG 硬件分区、时间片共享、MPS 并发执行与 HAMi 用户态库拦截在显存、算力和故障隔离上的差异，算清 MIG 固定切片损耗与重切分停整节点的真实代价；接着衔接 Kubernetes v1.34 GA 的 DRA（`resource.k8s.io/v1`）机制，解释它如何突破整数计数器天花板，并阐明 `kubelet` 拓扑管理器与跨卡 NVLink 调度的边界，最终落到基于不可压缩资源与剩余损失的抢占判据、选型决策树与三个典型反例。

## 一张 GPU 如何变成整数资源：Device Plugin 三段式交接与结构性盲区

今天我和你分享的主题是：GPU 在 Kubernetes 里究竟是如何完成调度与分配的，以及当你希望把一张昂贵的加速卡切给多个任务共享时，不同技术路线之间的隔离边界和真实代价分别在哪里。

在上一篇文章 [[云原生/AI算力集群工程/03 集群交付——裸金属、驱动栈与 GPU Operator|集群交付与 GPU Operator]] 中，我们已经把宿主机内核驱动、容器工具包以及 GPU Operator 这一整套地基铺好了。

接下来自然轮到了控制面与调度层最容易让人产生误解的一环：一张插在 PCIe 槽位或 SXM 模组上的物理 GPU，在 Kubernetes 集群里其实同时以三种形态存在。

在调度器眼里，它只是一个整数；在 `kubelet` 眼里，它是一组设备 ID；而在业务容器眼里，它是一份环境变量加上几个被挂载进来的设备节点。

把这三种形态缝合在一起的组件，就是 Device Plugin（设备插件）。

在聊它的实现之前，我们不妨先回到没有 Device Plugin 的早期时代看一眼，那样你就能一眼明白为什么 Kubernetes 社区非要把接口定得这么克制。

当时想让 `kube-scheduler` 认识 GPU 这类第三方硬件，其实只有两条路可走。

第一条路是直接修改 Kubernetes 核心源码，把显卡型号和分配逻辑硬编码进控制面，代价是每多一个加速器厂商、每换一代卡都要跟着核心项目一起发版。

第二条路是使用早期版本提供过的不透明整数资源（Opaque Integer Resources），它虽然允许自定义资源名，但命名空间被死死限制在 `kubernetes.io/` 之下，表达能力贫乏到只能当一个纯计数器用，后来被扩展资源（Extended Resources）整体取代。

这两条路共同指向了同一个工程结论：核心编排项目不该去背负千奇百怪的硬件多样性。

于是 Kubernetes 在 v1.8 引入了 Device Plugin 框架，v1.10 推进到 Beta，而 `kubelet` 侧与之配套的设备管理器（Device Manager）则在 v1.26 正式达到 GA 稳定状态。

不过，这个组件的名字起得确实容易让人误会，你一定要先在心里立住一个最关键的前提：**Device Plugin 根本不是调度器，它在选节点的整个决策过程里没有任何发言权，只负责向 `kubelet` 上报设备数量并执行最终的节点内分配配置。**

想看透这句话，我们只要把它的运行生命周期拆开成三段，就能看得一清二楚。

一个 NVIDIA 设备插件通常以 DaemonSet 的形式跑在每台 GPU 节点上。

启动后，它先在初始化阶段完成驱动版本检查、调用底层工具确认物理卡列表，必要时调整计算模式；紧接着它必须先拉起自己的 gRPC 服务端，监听宿主机 `/var/lib/kubelet/device-plugins/` 目录下的一个 Unix Domain Socket（例如 `nvidia.sock`）。

需要注意的是，`/var/lib/kubelet/device-plugins/` 这个目录路径在 `kubelet` 源码里是硬编码的，不受 `--root-dir` 等启动参数的影响，且启动顺序绝不能颠倒——插件必须先能对外提供 gRPC 服务，注册动作才有意义。

只有等插件自己的 gRPC 服务真正进入监听状态之后，它才会反向连接 `kubelet` 暴露在 `/var/lib/kubelet/device-plugins/kubelet.sock` 上的 `Registration` 服务发起注册。

注册请求体里带着三样核心字段：插件自己的 socket 文件名、编译时匹配的 API 版本（`v1beta1`），以及打算上报的扩展资源名（必须符合 `vendor-domain/resourcetype` 规范，比如 `nvidia.com/gpu`）。

注册一旦成功，`kubelet` 就会主动建立一条 `ListAndWatch` 长连接流，持续接收插件推送的设备 ID 列表和每台设备的健康状态，然后顺手把健康设备的总数写进 Node 对象的 `status.capacity` 与 `status.allocatable` 字段里。

我们把这整套从插件注册、健康记账到 Pod 绑定后的三段式分配交接画成一张时序图，你可以顺着编号把每一步的调用方和输入输出核对一遍。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant P as "Device Plugin DaemonSet"
    participant K as "kubelet Device Manager"
    participant API as "API Server 与 Node 对象"
    participant S as "kube-scheduler"
    participant R as "容器运行时 nvidia-container-runtime"

    P->>P: "1. 启动 gRPC 服务，监听 xxx.sock"
    P->>K: "2. 调用 kubelet.sock 注册 (socket/version/resource)"
    K->>P: "3. 建立 ListAndWatch 长流"
    P-->>K: "4. 上报设备 ID 列表与 Health 状态"
    K->>API: "5. 更新 Node capacity 与 allocatable 整数"
    S->>API: "6. 仅按整数比较 requests 与 allocatable，绑定节点"
    API-->>K: "7. Pod 到达本节点，同步触发分配"
    K->>P: "8. 可选：GetPreferredAllocation 询问偏好设备 ID"
    K->>P: "9. 必选：Allocate(已选设备 ID 列表)"
    P-->>K: "10. 返回 env / mount / device / annotation / CDI"
    K->>R: "11. 经 CRI 传递参数，运行时注入驱动库与设备节点"
```

图 1 Device Plugin 注册、健康上报与三段式 GPU 分配交接时序

如上图所示，整次 GPU 分配其实是被 `kube-scheduler`、`kubelet` 设备管理器和设备插件这三个角色严格接力完成的，每一段的边界都非常锋利。

第一段发生在 `kube-scheduler` 侧，它压根不会去连什么 `xxx.sock`，甚至不知道集群里到底有没有 Device Plugin 正在运行。

调度器做的唯一事情，就是拿 Pod YAML 里声明的 `nvidia.com/gpu` 数量去比对节点对象快照里的 `status.allocatable` 整数余量，够了就写回 `pods/binding`。

至于挑出来的那张卡是哪一代架构、显存有多大、连在哪条 PCIe Switch 上，它一概不知。

而且 API Server 在接收 Pod 请求时，还会用三条极其刚性的规则把扩展资源的表达力死死框住。

第一条是整数校验：合法的写法只有 `3`、`3000m`（等价于 `3`）或者 `3Ki` 这类能折算成整数的值，像 `0.5` 或者 `1500m` 这种带小数的请求会在 API 层直接被拒绝。

第二条是禁止超卖：同一个容器的 `requests` 与 `limits` 必须严格相等（在 Pod YAML 里通常只写 `limits`，API Server 会自动推导相等的 `requests`）。

这一规则带来的连带效果是，所有申请 GPU 的单容器 Pod 天然都会落入 `Guaranteed` QoS 类别。

第三条是禁止跨容器共享：Kubernetes 官方文档明确写着 `Devices cannot be shared between containers`，也就是说一个设备 ID 一旦分给了某个容器，在它释放之前，同一台节点上的其他容器绝对拿不到这个 ID。

看到这里，你可能会好奇：为什么扩展资源非要把自己限制在「整数个」上，难道就不能让 `nvidia.com/gpu` 支持写成 `0.5` 吗？

其实这背后绝不是设计者的疏忽，而是由三层现实约束共同决定的。

首先，扩展资源在调度器里只有「可比较、可累加」这一种标量语义，GPU 并不像 CPU 时间片那样存在天然统一的「毫卡」度量衡。

其次，既然不可超卖，调度器与 `kubelet` 两侧的总账就必须严丝合缝，一旦允许浮点数就可能因为舍入差异出现「控制面显示有余量、节点端却分配失败」的幽灵状态。

最关键的是，半张卡在不同方案里对应的时间片、MIG 硬件分片或用户态显存配额，三者的隔离语义天差地别，如果全塞进同一个 `0.5` 小数里，连「隔离强度」这个核心概念都会被抹平。

接下来看第二段交接，这一步发生在 Pod 已经绑定到目标节点之后，由 `kubelet` 的 Device Manager 正式接手。

设备管理器在本地维护着一份 `checkpoint` 状态文件，专门记录「哪个设备 ID 分给了哪个容器的哪个请求」。

这正是 v1.10 到 v1.26 迈向 GA 过程中最关键的一块可靠性拼图——假如没有这份持久化账本，`kubelet` 进程哪怕只是重启了一次，就会把正在跑训练任务的显卡当成空闲设备重复派发出去。

我们可以直接翻出 Kubernetes 文档里 `DevicePlugin` gRPC 服务定义的四个核心方法，对照着看清它们各自的职责。

```protobuf
service DevicePlugin {
  // 声明本插件支持哪些可选调用，kubelet 会先调用此方法探路
  rpc GetDevicePluginOptions(Empty) returns (DevicePluginOptions) {}
  // 持续推送设备 ID 列表及每台设备的健康状态
  rpc ListAndWatch(Empty) returns (stream ListAndWatchResponse) {}
  // 必选：针对已确定的设备 ID 返回容器注入所需的五类修改
  rpc Allocate(AllocateRequest) returns (AllocateResponse) {}
  // 可选：从可用设备池中推荐一组偏好设备 ID，仅供 kubelet 参考
  rpc GetPreferredAllocation(PreferredAllocationRequest) returns (PreferredAllocationResponse) {}
}
```

在这段定义里，初学者最容易把 `Allocate` 和 `GetPreferredAllocation` 混为一谈。

实际上，`Allocate` 是必须实现的、会产生真实分配后果的执行接口：它的输入是 `kubelet` 已经拍板的设备 ID 列表，输出是 `ContainerAllocateResponse`。

这个响应体里可以携带注解（annotations）、设备节点（devices）、环境变量（envs）、挂载点（mounts）以及完全限定的 CDI 设备名这五类修改——这五类字段，就是设备插件把硬件塞进容器的全部手段。

而 `GetPreferredAllocation` 是 Kubernetes v1.19 引入的可选接口，插件必须先在 `GetDevicePluginOptions` 里把 `GetPreferredAllocationAvailable` 标志位置为 `true`，`kubelet` 才会来问它。

它的输入是当前可用设备全集加上一组必须包含的设备 ID，输出是一组建议优先选择的设备 ID；需要明确的是，文档里写得很清楚，`kubelet` 并不保证一定采纳这份建议。

更关键的是，由于它发生在 Pod 绑定节点之后，插件此时能看到的永远只有本机这几张卡，根本没有集群级视野。

随后是第三段交接：`kubelet` 把 `Allocate` 返回的五类修改交给 CRI，容器运行时（例如 `nvidia-container-runtime`）再将其翻译成 OCI 运行时配置。

在经典 NVIDIA 插件路径里，插件通常只注入一个值为设备 UUID 的 `NVIDIA_VISIBLE_DEVICES` 环境变量，真正的 `/dev/nvidia*` 设备节点和宿主机驱动库挂载，都是由 `nvidia-container-runtime` 读到这个环境变量后自动补齐的。

你可以在节点上直接用 `crictl inspect` 查看一个 GPU 容器的环境变量，验证这一注入结果。

```bash
$ crictl inspect <container-id> | grep -A 3 "NVIDIA_VISIBLE_DEVICES"
        {
          "key": "NVIDIA_VISIBLE_DEVICES",
          "value": "GPU-a1b2c3d4-0001-0000-0000-000000000001,GPU-a1b2c3d4-0002-0000-0000-000000000002"
        },
```

可以看到，容器运行时接到的只是两个 UUID 字符串，它并不会去回查 `kube-scheduler` 的决策日志。

你别小看这一段「靠环境变量和挂载驱动运行时」的设计，后面我们要讲的时间片共享和 HAMi 用户态库拦截方案，之所以能让容器里的 `nvidia-smi` 看到伪造的卡数或显存容量，靠的正是截获并改写这一段。

不过，正因为 `ListAndWatch` 流成了 `kubelet` 和 Node 对象之间的唯一健康与数量通道，这套松散耦合架构在真实线上集群里藏着五种非常典型的视图失配现象。

最常碰到的第一种是插件 DaemonSet 崩溃或重启。

一旦 `ListAndWatch` 流中断或 socket 被误删，`kubelet` 会把该插件上报过的设备从节点上整体摘掉，`capacity` 与 `allocatable` 同步归零，于是这台机器在几分钟内变成一台「没有 GPU」的节点，但上面已经在跑的训练任务却毫不知情地继续算着。

所以遇到「机器明明插着卡、调度器却死活不派活」，第一步该查的是设备插件 Pod 是否健康，而不是去重启节点。

第二种是插件主动把某张故障卡标为不健康。

此时你去运行 `kubectl describe node`，会看到下面这种极具诊断意义的差值输出。

```bash
$ kubectl describe node gpu-node-07 | grep -A 6 "Capacity:"
Capacity:
  cpu:                128
  nvidia.com/gpu:     8
Allocatable:
  cpu:                126
  nvidia.com/gpu:     7
```

对照上下两组数字，节点上的 `allocatable` 已经减成了 `7`，而 `capacity` 依然保持 `8`——两者差值就是被标为不健康的坏卡数，排查方向应该立刻转向 XID 错误与 DCGM 指标，而不是去查租户配额。

需要特别留意的是，**已经分配到这张坏卡上的旧 Pod 并不会被 `kubelet` 自动驱逐**，它只会继续运行直到 CUDA 调用报错进入 `Failed`，或者在 `restartPolicy: Always` 下陷入反复重启的死循环，后续的自愈与节点隔离必须靠 [[云原生/AI算力集群工程/09 稳定性治理——掉卡、坏节点与自愈|稳定性治理]] 里的上层机制承接。

第三种是 `kubelet` 重启时本地 `checkpoint` 文件（通常位于 `/var/lib/kubelet/device-plugins/kubelet_internal_checkpoint`）丢失或未随根目录持久化，这会让已在运行的 GPU 被误判为空闲，直接导致新旧 Pod 撞车。

第四种是升级时插件 API 版本与 `kubelet` 不匹配，导致注册被拒或立即断开；稳妥的升级顺序应当先确认双版本兼容，再分批滚动切换。

第五种则是混装节点上的不可控选卡。

举个例子，假如一台机器混装了 4 张高显存新卡和 4 张老卡，在调度器眼里它们统统被记成 `nvidia.com/gpu: 8`，一旦一个请求 4 张卡的 Pod 被随机绑进来而 `kubelet` 恰好挑中了那 4 张老卡，容器拉起后就会在模型加载阶段直接触发 OOM 崩溃，而 Pod 的 `Pending` 与 `Running` 状态对此毫无预警能力。

## 共享方案的隔离光谱：整卡独占、MIG、时间片、MPS 与 HAMi

理解了 Device Plugin「只数整数、不看拓扑」的底牌，接下来我们就可以顺理成章地面对算力集群里最绕不开的一个现实矛盾。

整卡独占的利用率实在太低，尤其是线上推理请求具有明显的波峰波谷，开发调试同学甚至大部分时间都在改代码和编译 kernel，如果每个任务都锁死一整张昂贵的 GPU，卡时账单很快就会失控。

于是社区和厂商围绕「把一张卡切给多个使用者」演化出了多种方案。

**评判任何 GPU 共享方案，都不能只笼统地问「能不能切」，而必须把隔离边界拆成显存隔离、算力隔离和故障隔离这三个独立维度逐一核对。**

其中显存隔离决定了邻居的模型权重会不会把我的进程挤爆，算力隔离决定了邻居跑满 SM 时我的尾延迟会不会飙升，故障隔离则决定了同卡某个进程触发严重 XID 错误或把上下文搞崩时，邻居会不会跟着一起陪葬。

沿着「隔离强度从强到弱、从硬件分区到软件用户态拦截」的方向排列，我们就能得到下面这条非常清晰的共享方案光谱。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["整卡独占<br/>物理隔离最强<br/>利用率偏低"] --> B["MIG 硬件分区<br/>SM/显存/L2 物理切分<br/>切片固定不可超用"]
    B --> C["HAMi 类库层配额<br/>LD_PRELOAD 拦截 CUDA<br/>守规进程内显存硬限"]
    C --> D["MPS 并发共享<br/>Hyper-Q 多进程并行<br/>CUDA 层配额无故障隔离"]
    D --> E["时间片共享<br/>replicas 轮流使用<br/>无显存与故障隔离"]
    E --> F["无隔离裸共享<br/>多进程直接争抢"]

    classDef strong fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef weak fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class A,B strong
    class C,D mid
    class E weak
    class F bad
```

图 2 GPU 共享方案按隔离强度排列的硬件至软件光谱

从上图中不难看出，越往左靠，隔离边界画得越靠近硅片，越可靠但也越僵硬；越往右靠，切片越灵活、利用率越容易拉高，但邻居之间彼此「连坐」的风险也就越大。

接下来我们沿着这条光谱逐个拆开它们的实现机制。

先看最左侧的整卡独占。一个 Pod 申请 `nvidia.com/gpu: 1`，容器里拿到的是整张物理卡的文件描述符，显存、SM 算力和故障域天然独立。

除了隔离无懈可击之外，整卡独占还有一个很容易被忽视的好处：它对可观测、配额和计量系统完全透明，指标能精确归到容器，故障能定位到具体租户，成本也能按 GPU-hours 直接结算；一旦你往右跨入共享方案，这些周边治理能力往往会跟着逐项退化。

往右一格是 MIG（Multi-Instance GPU，多实例 GPU）。

它把切分动作直接做在了硬件层：在 Ampere 及之后架构的数据中心级 GPU（比如 A100、H100，消费级 GeForce 系列不支持）上，物理卡被切分成多个独立的 GPU 实例（GI，GPU Instance），每个 GI 拥有物理独立的 SM 切片、显存分片、L2 缓存分片、拷贝引擎和按比例分配的 DRAM 带宽。

因此 MIG 的显存、算力和故障隔离强度都无限接近整卡独占——至于它为什么不能拿来随便切分训练任务，我在下一节专门为你算清楚这笔账。

再看右侧最容易上手的纯软件路线：时间片共享（time-slicing）。

时间片共享的实现几乎简单到令人意外，设备插件只需通过配置里的 `replicas` 参数，把一张物理卡「一变多」地谎报成 N 份副本给 `kubelet`，调度器自然也就以为这台节点有 N 个可分配单位。

下面是一份典型的 NVIDIA GPU Operator 时间片 `ConfigMap` 片段。

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: time-slicing-config
  namespace: gpu-operator
data:
  any: |-
    version: v1
    flags:
      migStrategy: none
    sharing:
      timeSlicing:
        renameByDefault: true
        failRequestsGreaterThanOne: true
        resources:
        - name: nvidia.com/gpu
          replicas: 4
```

这段配置里的三个开关各自踩着一处真实工程痛点：`replicas: 4` 表示把每张物理卡上报成 4 份时间片副本；`renameByDefault: true` 会让插件把资源名改写为 `nvidia.com/gpu.shared` 并把原生 `nvidia.com/gpu` 容量归零，从而允许集群里同时维护「独占池」和「共享池」而绝不混淆；而 `failRequestsGreaterThanOne: true` 则是用来防止业务误解的防呆闸门。

而在容器真正跑起来之后，这 4 个 Pod 各自都以为自己独占了一整张卡，实际上是由 GPU 驱动和硬件上下文调度器按时间片轮流切换执行它们的任务。

这里必须直面那个在生产事故复盘里反复出现的问题：在时间片共享下，一个进程 OOM 会不会影响同一张卡上的其他 Pod？

答案是毫无疑问的「会」。因为所有副本共享的就是同一块物理显存，没有任何按副本生效的显存上限；只要某个邻居的模型加载多吃了一点显存，你的下一次 `cudaMalloc` 就会直接收到 `CUDA_ERROR_OUT_OF_MEMORY`。

NVIDIA GPU Operator 官方文档也把话写得很直白：与 MIG 不同，时间片副本之间既没有显存隔离也没有故障隔离，对某些容忍度高的负载来说只是「总比完全不能共享好」。

时间片共享里还有两个极易踩中的语义细节。

第一，**申请 2 个时间片副本并不等于能拿到 2 倍算力**：GPU 只会在所有活跃进程之间按时间均分，不会看你在 Kubernetes YAML 里填了 `2` 就给你双倍配额，这正是上面配置里一定要打开 `failRequestsGreaterThanOne: true` 的原因。

第二，启用时间片之后节点标签会自动变更，默认情况下 `nvidia.com/gpu.product` 会加上 `-SHARED` 后缀并写入 `nvidia.com/gpu.replicas`；同时更关键的是，DCGM-Exporter 将无法把采集到的 GPU 指标关联回具体的业务容器，监控粒度直接退化到卡级。

这会连带导致按租户拆分的算力计量和成本分摊失去底层数据支撑，相关账目影响你可以结合 [[云原生/AI算力集群工程/07 算力计量与成本管理|算力计量与成本管理]] 对照评估。

紧挨着时间片的另一种底层并发机制，是经常被商用共享方案拿来做底座的 MPS（Multi-Process Service，多进程服务）。

在默认 CUDA 模式下，同一张卡上的不同进程各自维护独立的 CUDA 上下文，它们的 kernel 只能按时间片串行轮转，无法在硬件上重叠执行；也就是说，哪怕进程 A 的小 kernel 只占用了 20% 的 SM，进程 B 的 kernel 也只能在一旁干等。

而 MPS 在宿主机上拉起了一个控制守护进程和若干服务进程，让多个客户端进程的 kernel 可以经由 Hyper-Q 硬件队列真正并发执行、同时占满闲置的执行单元。

换句话说，时间片是「把时间切成多份轮着用」，双方都满载时总耗时不会缩短；MPS 则是「把一张卡空闲的算力单元同时塞满」，在单进程吃不满 SM 的场景里能实打实地压低尾延迟、提升吞吐。

MPS 同时提供了两个常用环境变量来做软硬适中的配额约束：`CUDA_MPS_ACTIVE_THREAD_PERCENTAGE` 用于限制客户端进程能动用的活跃线程百分比（算力配额），而 `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT`（或在控制守护进程侧通过 `set_default_device_pinned_mem_limit` 设置默认值）用于限制客户端经由 CUDA API 可分配的显存上限。

不过你千万别把 MPS 当成「轻量级 MIG」——它的配额是在 CUDA 运行时层由 MPS 服务进程执行的，不是硬件分区，一旦某个客户端触发了上下文级崩溃，挂在同一个 MPS 服务进程底下的所有邻居依然会跟着一起翻车。

再往中间看一档，就是以 HAMi（原名 `k8s-vGPU-scheduler`）为代表的「用户态动态库拦截」路线。

HAMi 的整体架构可以拆成三块：与 `kube-scheduler` 并排运行的调度器扩展（负责按剩余显存与算力挑卡并把选卡结果写进 Pod 注解）、节点上的设备插件（负责另立 `nvidia.com/gpumem` 和 `nvidia.com/gpucores` 等自定义资源名上报，绕开原生 `nvidia.com/gpu` 只认整数的限制），以及在 `Allocate` 阶段通过 `hostPath` 挂载进容器的 `libvgpu.so`（即 HAMi-Core）。

下面是一个业务容器通过 HAMi 申请「1 张虚拟卡、20 GB 显存配额和 30% 算力配额」的最小 YAML 片段。

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: infer-vgpu-demo
spec:
  containers:
  - name: app
    image: nvidia/cuda:12.4.1-base-ubuntu22.04
    command: ["sleep", "3600"]
    resources:
      limits:
        nvidia.com/gpu: "1"
        nvidia.com/gpumem: "20000"
        nvidia.com/gpucores: "30"
```

在这个请求进入节点并完成 `Allocate` 后，设备插件会借助 `/etc/ld.so.preload` 让容器里的每个进程在加载 CUDA 动态库之前先加载 `libvgpu.so`，并把显存上限 `CUDA_DEVICE_MEMORY_LIMIT_<idx>` 和算力上限 `CUDA_DEVICE_SM_LIMIT` 通过环境变量传进去。

此后，进程每一次调用 CUDA 申请显存，都会被 `libvgpu.so` 截获并累加核对，一旦超过 `20000 MiB` 配额就直接返回 `CUDA_ERROR_OUT_OF_MEMORY`；当你在容器里运行 `nvidia-smi` 通过 NVML 查询显存容量时，看到的也是动态库伪造出来的配额值，而不是物理卡的真实容量。

那么，HAMi 这类库层配额的强制力到底算硬隔离还是软隔离呢？

最严谨的回答必须分两层来说：对于老老实实走默认启动入口、通过标准 CUDA API 申请显存的业务程序，它在显存分配上是硬拒绝，绝不会像纯时间片那样无上限互踩。

但是，**因为它的拦截点完全位于用户态动态库里，一旦遇到进程环境变量被重置或有人直接绕开 CUDA 接口触碰设备，这道限制就会立刻退化成软约束。**

举个 HAMi 官方文档自己都专门提示过的反例：假如有人通过 SSH、`su -`、`sudo` 或者 `cron` 新开登录会话启动进程，新会话不会继承容器入口进程的环境变量，此时 HAMi-Core 读不到限额变量就会把上限当成 `0`（即不作任何限制），这部分用量甚至不会被记入该 Pod 的账本。

为此官方专门设计了把限额写入只读配置文件并随容器挂载下发的新机制来堵住这个漏口。

因此，这类方案非常适合公司内部可信团队之间做资源治理和成本分摊，却绝不能被当作防恶意代码越权的安全边界——互相不信任的多租户场景，依然必须回到 MIG 或者整卡独占。

为了方便你在方案评审时一眼比清各维度的取舍，我把这几类方案的核心能力差异和参考利用率区间整理到了下面这张对照表里。

需要提前说明的是，表中的显存和算力利用率数字仅作说明量级的示例区间，并非基准测试实测值，实际表现会随请求间隔、batch 大小和模型尺寸明显波动。

| 对比维度 | 整卡独占 | MIG 硬件分区 | HAMi 类库层配额 | MPS 并发共享 | 时间片共享 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 分配粒度 | 1 张物理卡 | 1 个 GPU 实例（GI） | 显存 MiB 与算力百分比 | 活跃线程比例与显存上限 | 1 个虚拟副本（共享整卡） |
| 显存隔离 | 物理独立 | 物理独立，分片固定 | 拦截 CUDA 调用，守规进程硬限 | 服务进程级限制，非硬件分区 | 无，共享同一块物理显存 |
| 算力隔离 | 物理独立 | SM 切片物理独立 | 按 SM 百分比用户态限流 | Hyper-Q 并发，线程比例约束 | 无，按时间片均分 |
| 故障隔离 | 物理卡级 | 实例级 | 无，同卡可能连坐 | 无，服务上下文崩溃影响邻居 | 无，同卡连坐 |
| 可超卖与资源名 | 否；`nvidia.com/gpu` | 否；同名或 `nvidia.com/mig-*` | 是；自定义如 `nvidia.com/gpumem` | 视上层插件封装而定 | 是；`nvidia.com/gpu` 或 `.shared` |
| 重配置代价 | 无 | 须停整节点全部 GPU 负荷 | 需重启插件或更新下发配置 | 需重启 MPS 守护进程 | 需重启插件 DaemonSet |
| 监控归因粒度 | 容器级 | 实例级 | 库层上报，需配套采集 | 需结合进程/服务侧统计 | 退化到卡级，无法归到容器 |
| 显存/算力利用率示例 | 20%-40% / 15%-35% | 45%-65% / 35%-55% | 50%-75% / 40%-60% | 视并发互补程度高于轮转 | 60%-85% / 50%-75% |
| 典型适用场景 | 多机训练、强隔离租户 | 显存可预估的在线推理 | 内部共享池、显存配额分摊 | 单进程吃不满 SM 的推理并发 | 开发调试、低负载内部实验 |

看这张表时有个最实用的用法：别先盯着「时间片能把利用率拉到 80%」心动，先去量一下你当前独占池的真实利用率。

如果独占池的算力利用率只有 20% 出头，而模型显存上界又很稳定，切成 MIG 把利用率推到 50% 上下并换回双倍密度显然很划算；相反，如果线上独占卡本来就已经稳定跑在 60% 以上，强行上共享方案不仅省不出多少卡，反而白白背上了额外的调度损耗、监控退化和排障复杂度。

## 为什么 MIG 适合推理却不适合训练：硬件切分账与节点生命周期代价

在前面几种共享方案里，MIG 是最容易在概念验证（PoC）阶段显得「既要又要、两全其美」的一项技术——它既能把一张卡切开提高并发密度，又能给出接近物理卡的硬件级隔离。

然而，一旦你真正把它搬进大规模生产环境，很快就会撞上三笔在单机 PoC 里根本碰不到的隐性代价：切片规格完全由硅片布局锁死、切片之间不能弹性借用显存、以及每次重切分都必须把整台节点上的 GPU 业务全部清空停机。

先钻进一张物理 GPU 内部，看清 MIG 到底切掉了哪几样硬件资源。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    G["一张物理 GPU（Ampere / Hopper 数据中心级）<br/>SM 池 / HBM 显存池 / L2 缓存 / 拷贝引擎"]
    G --> G1["GPU 实例 GI-A<br/>独立 SM 切片 + 显存分片 + L2 + 拷贝引擎"]
    G --> G2["GPU 实例 GI-B<br/>独立 SM 切片 + 显存分片 + L2 + 拷贝引擎"]
    G --> G3["GPU 实例 GI-C<br/>独立 SM 切片 + 显存分片 + L2 + 拷贝引擎"]
    G1 --> C1["计算实例 CI-1（可继续细分计算单元）"]
    G1 --> C2["计算实例 CI-2"]
    G2 --> C3["计算实例 CI-1"]
    G3 --> C4["计算实例 CI-1"]

    classDef root fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gi fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ci fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class G root
    class G1,G2,G3 gi
    class C1,C2,C3,C4 ci
```

图 3 一张物理 GPU 内部的 MIG（GPU Instance 与 Compute Instance）硬件切分结构

如上图所示，MIG 的物理隔离单位是 GPU 实例（GI，GPU Instance），每个 GI 内部还可以进一步切分出计算实例（CI，Compute Instance）。

被切分并分配给各个 GI 独占的，不只是你最熟悉的显存，还有对应的 SM 计算单元切片、一份独立的 L2 缓存、拷贝引擎，以及按显存份额成比例划出的 DRAM 带宽。

这里最容易踩中的认知误区，是以为 MIG 可以像虚拟机分内存一样任意指定「我要 3/8 的显存配 1/7 的算力」。

其实切分粒度完全受制于芯片内部的物理阵列布线。

以 A100 一代为例，整卡 SM 按 7 份切分，显存则按 8 份切分，因此单卡最多只能切出 7 个 GI；它的 profile 命名形如 `1g.10gb`，其中前面的 `1g` 指的是 1/7 的算力切片，后面的 `10gb` 指的是 80 GB 显存里的 1/8 分片。

分子的分母根本不一样，算力与显存的组合并不是连续可调的，所以绝大多数拍脑袋想出来的配比根本不存在合法 profile。

更严谨的做法是，千万不要照抄网上流传的 profile 速查表，哪怕是同一型号显卡，不同显存容量或固件版本下允许的组合上限都可能不一样。

每次规划前，直接登录目标机器敲下面这条命令核实硬件到底支持哪些 profile。

```bash
$ nvidia-smi mig -lgip
GPU 0: NVIDIA H100 80GB HBM3
  Name            ID   Instances   Memory(MiB)   P2P   SM   CE   ENC
  MIG 1g.10gb     19      7/7         9984       No    16    1    0
  MIG 2g.20gb     14      3/3        20096       No    32    2    0
  MIG 3g.40gb      9      2/2        40192       No    48    3    0
```

看上面这组以 H100 80 GB 官方标签数值校准的示意输出，有两个细节值得你反复盯住。

第一看 `SM` 与 `Memory`：`1g.10gb` 分到的并不是理论上的 `132 / 7 ≈ 18.8` 个 SM，而是硬件布线取整后的 `16` 个 SM、约 `9984 MiB` 显存、`1` 个拷贝引擎以及 `0` 个编码器（实际值以目标卡实测输出为准）。

第二看 `P2P` 这一栏——全部写着刺眼的 `No`。

记住这个 `No`，它就是为什么 MIG 与大规模多卡训练天然八字不合的直接硬件铁证。

顺便我们也可以算一笔很多人没意识到的「切分损耗账」。

假如用一组示例数值来演示计算口径：某张整卡假设拥有 132 个 SM 和约 80 GB 显存，切满 7 个 `1g.10gb` 实例后，每个实例分到 16 个 SM 与约 9.7 GB 显存，7 个加在一起一共只有 `7 × 16 = 112` 个 SM 和约 `68 GB` 显存。

这意味着整整 `20` 个 SM（约占整卡算力的 15%）和大约 `12 GB` 显存因为硬件取整与管理保留而落在了切片之外，根本无法分配给任何任务。

这笔账并不代表 MIG 不能用，而是提醒你：选 profile 本质上是在「更细的切分粒度」和「更小的取整损耗」之间做权衡。

用大一点的切片（比如 `3g.40gb`）时单实例份额更贴近整卡比例，但每张卡只能放 2 个任务，遇到 30 GB 装不下或只要 10 GB 的任务时，外部碎片反而可能更高。

接下来再看 Kubernetes 设备插件把这些 MIG 实例暴露给调度器时的两种呈现策略：`single` 与 `mixed`。

选择 `single` 策略时，节点上所有的物理 GPU 都必须开启 MIG，每张卡至少切出一个实例，而且所有实例必须采用完全相同的 profile；此时设备插件把每个实例都统一上报成 `nvidia.com/gpu` 资源，节点标签 `nvidia.com/gpu.product` 则变成 `型号-MIG-profile` 的形式。

这个策略只适合高度同构、全节点统一规格的推理节点池。

选择 `mixed` 策略时，节点上既允许混装多种不同的 profile，也允许部分 GPU 保持整卡不开 MIG；设备插件会按 profile 拆成各自独立的资源名上报，比如 `nvidia.com/mig-1g.10gb`、`nvidia.com/mig-3g.40gb`。

与此同时，GPU Feature Discovery（GFD）会给每种 profile 补齐 `.count`、`.memory`、`.multiprocessors`、`.engines.copy` 这一整套特征标签，方便上层按能力筛选而不是硬编码型号名。

为什么混装节点绝对不能用 `single` 策略呢？道理很简单：在 `single` 下 `1g` 实例和 `3g` 实例全叫 `nvidia.com/gpu`，调度器根本分不出大小，一个需要大显存切片的推理 Pod 极有可能被绑到小切片上直接启动失败。

顺带还要澄清一个流传很广的误解：在技术实现上，NVIDIA 允许你把 MIG 与时间片叠加使用——也就是在一个已经切出来的硬件 GI 实例上，再通过设备插件把 `replicas` 设成大于 `1` 分给多个 Pod。

虽然这能跑通，但在生产多租户场景里你必须极度克制：这么做等于在刚刚花大代价换来的硬件隔离上面，亲手拆掉显存隔离和故障隔离两堵墙，把邻居重新放进同一个爆炸半径里，只适合开发测试环境临时榨取密度。

真正让很多团队在上线后直呼「后悔」的第三笔代价，是重切分必须停掉整台节点上的 GPU 业务。

当你修改节点标签切换 MIG 几何时，可以通过下面这条命令实时观察 MIG 管理器推动节点状态机的迁移过程。

```bash
$ kubectl label nodes gpu-node-08 nvidia.com/mig.config=all-1g.10gb --overwrite
$ kubectl get nodes gpu-node-08 -L nvidia.com/mig.config,nvidia.com/mig.config.state
NAME          STATUS   ROLES    AGE   VERSION   MIG.CONFIG    MIG.CONFIG.STATE
gpu-node-08   Ready    worker   42d   v1.31.2   all-1g.10gb   pending
```

执行完这条打标动作后，MIG 管理器并不会「热调整」哪一张空闲卡——它会先停掉这台节点上所有使用 GPU 的 Pod，甚至包括设备插件自身、GFD 和 DCGM Exporter，然后下发新硬件几何配置（某些平台或驱动状态下还需要重启节点），期间 `nvidia.com/mig.config.state` 标签会依次经历 `pending`、`rebooting`、`success` 的状态迁移，等一切完成再把系统组件拉起来。

这就直接导出了一条不容违背的运维铁律：**MIG 的切分几何是节点池级别的静态生命周期属性，绝不是可以按单个作业动态切换的运行期参数。**

想把这笔代价控在合理范围内，工程上正确的做法只有两条。

第一，按 profile 预先划分不同的节点池（比如 `h100-1g.10gb` 池、`h100-3g.40gb` 池），把业务需求变更转化成「扩一个新池、灰度迁流量、下线旧池」，绝不去在线改造存量池子。

第二，把任何修改 `nvidia.com/mig.config` 标签的动作一律视作停业务变更，严格走变更审批、排水摘流与维护窗口通知流程。

算清了以上所有账，我们回过头来回答本节开头那个关键问题：为什么说 MIG 天然适合推理，却根本不适合多卡训练？

从推理服务的负载特征看，模型参数权重在上线那一刻就已经固定了，KV Cache 也随着最大并发数线性可估，算得出稳定的显存上界；一旦一个 7B 模型半精度权重连同缓存装不进 `1g.10gb`，换到 `2g.20gb` 节点池即可。

与此同时，推理多为单卡或少量卡横向加副本，不依赖跨卡全归约通信，实例级故障隔离还能保证单实例异常不会把同卡其他租户的服务一起拖下水——MIG 的「固定规格」在这里恰恰变成了极佳的可预测性。

反观大规模训练任务，它从头到尾都和 MIG 的设计约束正面相撞。

训练时的激活值显存占用会随 batch size、序列长度和并行策略大幅波动，切片固定把调参空间直接砍断，调个 batch 难道还要排维护窗口停整台节点重切 profile 吗？

更致命的是，多卡训练每走一步都要执行密集的集合通信（all-reduce），极度依赖高带宽 NVLink 域与点对点直通（P2P），而刚才 `nvidia-smi mig -lgip` 输出里那一行 `P2P: No` 已经说明 MIG 实例之间根本不提供对等通信语义，强行把训练塞进 MIG 切片等于主动废掉整套高速互联——相关带宽算术可以参考 [[云原生/AI算力集群工程/02 GPU 硬件与互联拓扑——NVLink、NVSwitch 与 PCIe 的带宽账|GPU 硬件与互联拓扑]]。

哪怕是单卡小模型训练，也往往只在显存余量留得极宽且确定永不扩多卡时才勉强适用，多数时候不如直接用时间片共享省心。

## 表达显存、算力与拓扑：从节点标签、拓扑插件到 DRA 动态资源分配

走完单卡切分的全部路线，我们再把视线抬高半层，回到集群调度器面对的一道老难题上。

一块 GPU 作为可调度资源，至少包含三个彼此正交、绝不能互相换算的物理维度：显存决定的是容量（不够就直接报 OOM 崩溃），算力决定的是吞吐（不够只会变慢），卡间互联决定的是多卡协同效率（跨低速总线时通信时间暴涨、扩展效率直接腰斩）。

而在前面几节里我们已经看得很清楚，原生 `kube-scheduler` 面对 `nvidia.com/gpu: 8` 这行申请时，只认识卡的数量，既不知道这 8 张卡是 80 GB 还是 24 GB，也不知道它们是齐刷刷连在同一个 NVLink 域内，还是横跨了两颗 CPU Socket 的 PCIe 交换芯片。

为了把这三个缺失的维度补给调度器，工程实践里先后演化出了节点标签加 `nodeAffinity`、拓扑感知调度插件、自定义资源名，以及如今正在成为终局方向的 Kubernetes DRA（动态资源分配）这四条路径。

第一条路径成本最低，也是几乎所有团队落地的起点：用节点标签（主要是 GFD 自动上报的 `nvidia.com/gpu.product`、`nvidia.com/mig.capable`、`nvidia.com/gpu.replicas` 以及管理员补充的自定义标签如 `gpu-topology.example.com/nvlink-domain`）配合 Pod 上的 `nodeAffinity` 把任务圈定到合适的节点集合里。

```yaml
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
        - matchExpressions:
          - key: gpu-topology.example.com/nvlink-domain
            operator: Exists
          - key: nvidia.com/gpu.product
            operator: In
            values: ["NVIDIA-H100-80GB-HBM3"]
```

这段配置的优点是零额外组件、完全复用原生调度器且方便审计，但它的盲区同样直白：标签本身没有任何 Schema 校验，写错一个字母不会报错，只会让 Pod 默默等在 `Pending` 或落进错误的机器。

而且标签天然是「节点级静态属性」，假如一台 8 卡节点内部恰好分为两组 4 卡 NVLink 子域，而你的任务只需要申请 4 张卡，纯节点标签根本没法表达「我要这 4 张卡落在同一个子域里」。

第二条路径就是引入拓扑感知调度插件，典型代表包括 HAMi 的调度器扩展、Volcano 的 GPU 拓扑插件等。

它们在调度器的过滤和打分阶段读取节点上报的设备级拓扑数据，一次性同时决定「选哪个节点」和「选该节点上的哪几张具体卡」，再把选定结果写进 Pod 注解，等 Pod 绑定到节点后，设备插件的 `Allocate` 直接照着注解完成分配。

不过，这里一定要立刻厘清一个极易张冠李戴的概念：**千万不要把 `kubelet` 内置的 Topology Manager 当成跨卡或跨节点的拓扑感知调度器。**

我在 [[云原生/Kubernetes核心原理与架构/20 kubelet 节点深潜与软多租户边界——SyncLoop、PLEG、拓扑管理器与集群隔离治理|软多租户边界]] 一文中曾详细拆解过 `kubelet` 的 Topology Manager：它确实会通过 Hint Provider 接口协调 CPU Manager、Memory Manager 与 Device Manager，按 `none`、`best-effort`、`restricted`、`single-numa-node` 四档策略，尽量保证分给单个 Pod 的 CPU 核、内存页和 GPU 落在同一个 NUMA 节点上。

但它完全在节点内部运行，不参与选节点决策，也根本不理解卡间 NVLink 互联域；指望打开 `single-numa-node` 就自动解决多卡训练跨 NVLink 域通信，是一笔经典的排查误判。

第三条路径是在原生扩展资源体系下拆出大量自定义资源名，比如 `example.com/gpu-a100-80g` 和 `example.com/gpu-h100-80g`。

它确实能解决同节点混装不同型号的区分问题，但每新增一种硬件代际、每多一种 MIG 切片，资源名清单和节点上报逻辑就会发生线性膨胀乃至组合爆炸。

正是在前三条路径都各自面临天花板的背景下，Kubernetes 社区才发起了从根本上重构异构硬件调度的第四条路径——动态资源分配（DRA，Dynamic Resource Allocation）。

我在 [[云原生/Kubernetes核心原理与架构/19 默认调度器与高级调度——Scheduling Framework、亲和性、抢占与 DRA 动态资源分配|DRA 动态资源分配]] 中已经完整剖析过它的内部实现机制（KEP-3063 与引入结构化参数的 KEP-4381）：DRA 借鉴了 `StorageClass` / `PV` / `PVC` 的解耦模型，并在 Kubernetes v1.34 将 `resource.k8s.io/v1` API 正式推进到了 GA 稳定版本。

在现代 DRA 架构下，节点上的设备驱动不再往 `Node.status.allocatable` 里硬塞一个干巴巴的整数，而是直接发布 `ResourceSlice` 对象，把节点上每张卡的型号、精确显存字节数、PCIe 总线地址和所属 NVLink 域统统以结构化 `attributes` 和 `capacity` 写进控制面。

管理员定义集群级 `DeviceClass` 目录，而业务开发者则通过 `ResourceClaim` 或 `ResourceClaimTemplate` 携带 CEL 表达式与同域匹配约束发起设备级申请。

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: four-gpus-same-nvlink
spec:
  spec:
    devices:
      requests:
      - name: gpus
        exactly:
          deviceClassName: gpu.nvidia.com
          count: 4
          selectors:
          - cel:
              expression: 'device.capacity["gpu.nvidia.com"].memory.compareTo(quantity("80Gi")) >= 0'
      constraints:
      - requests: ["gpus"]
        matchAttribute: "gpu.nvidia.com/nvlinkDomain"
```

看清这份声明里的最后三行：`selectors` 直接用 CEL 筛选出显存大于等于 `80Gi` 的设备，而 `matchAttribute` 则把「4 张卡必须落在同一个 NVLink 域」写成了一等 API 契约。

最关键的是，得益于结构化参数机制，`kube-scheduler` 内置的 `DynamicResources` 插件直接在内存中完成 `ResourceClaim` 与 `ResourceSlice` 的精准匹配，再也不用依赖旧版本（v1alpha2）里又慢又脆弱的外部网络 gRPC 协商。

我们把拓扑感知扩展插件与现代 DRA 的完整流转路径画在一张图里做个直观对照，你可以一眼看出两者在职责收敛上的区别。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph EXT["传统路径：扩展调度器 + Device Plugin"]
        P1["Pod 声明 4 张卡"] --> S1["扩展调度器读拓扑插件数据<br/>挑卡并写回 Pod Annotation"]
        S1 --> B1["绑定 Pod 到节点"]
        B1 --> K1["kubelet 调 Allocate<br/>按注解解析并注入设备"]
    end

    subgraph DRA["现代路径：Kubernetes DRA (resource.k8s.io/v1)"]
        D2["节点 DRA Driver<br/>发布结构化 ResourceSlice"] --> API2["API Server 汇总设备属性与 NVLink 域"]
        P2["Pod 引用 ResourceClaim<br/>携带 CEL 选择器与 matchAttribute"] --> S2["kube-scheduler DynamicResources 插件<br/>内存直接匹配并完成设备级绑定"]
        API2 --> S2
        S2 --> K2["kubelet 与运行时经 CDI 准备设备<br/>支持跨容器与共享配置参数"]
    end

    classDef legacy fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef modern fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class P1,S1,B1,K1 legacy
    class D2,API2,P2,S2,K2 modern
```

图 4 传统扩展调度器路径与 Kubernetes DRA（结构化参数）设备级调度路径对比

从上图中不难看出，DRA 几乎一次性覆盖了前三种方案想要拼凑出来的全部表达力——「至少 80 GB 显存、必须落在同一个 NVLink 域、优先挑 MIG 实例、允许同 Pod 的监控容器安全共享设备访问权」，全部都能直接写成声明式 API 对象，而不必再去折算成整数或硬编码注解。

为了帮你判断现阶段自己的集群该停在哪一层、什么时候才值得迁往 DRA，我把这四种表达方式的核心差异整理到了下面这张表里。

| 表达方式 | 可表达的资源与拓扑范围 | 生态与维护成本 | 主要失效场景与迁移触发点 |
| :--- | :--- | :--- | :--- |
| 节点标签 + `nodeAffinity` | 节点级卡型、显存档位、整机互联域 | 极低，零额外组件，但依赖标签维护 | 标签写错静默失效；表达不了单节点内 4+4 的双 NVLink 子域 |
| 拓扑感知调度插件 | 节点内设备级选择、同域优先 | 中，需与 `kube-scheduler` 并排运维 | 插件升级与调度器版本及扩展点强耦合 |
| 自定义资源名 | 区分卡型号或固定切分档位 | 中，每增一款卡型或规格需改上报 | 卡型、切分形态一多立刻产生资源名组合爆炸 |
| Kubernetes DRA（`v1`） | 设备级属性、CEL 筛选、同域匹配、共享配置 | 较高，需驱动、调度器与运行时三侧配套 | 存量老集群迁移成本高；新建异构多加速器集群建议优先评估 |

其实在工程落地上，这四种路径并不是非此即彼的对立关系，而是有一条非常清晰的演进顺序。

第一层永远先用 GFD 节点标签把型号和互联域标清楚，这一步成本最低、排障也最透明；只有当集群里真的出现「同一台节点内部必须挑同 NVLink 子域的几张卡」这类痛点时，再引入拓扑感知插件。

而当你面临多种加速器代际、多种切分形态快速迭代、资源名与标签已经陷入组合爆炸时，就该把目光切向 DRA——同时注意它目前仍要求驱动、控制面和 CDI 运行时三侧齐备，更适合作为新建集群的默认选项，而非存量业务集群仓促推倒重来的起点。

需要补充一点边界衔接：无论 Device Plugin 还是 DRA，解决的都是单台节点内或单个 Pod 眼前的「挑哪张卡」问题；至于多机多卡分布式训练要求 64 个 Pod 要么一起启动要么全部等待，以及跨机房机架和交换机层级的互联拓扑调度，那是下一篇 [[云原生/AI算力集群工程/05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue|拓扑感知与批调度]] 要接棒解决的问题。

## 抢占代价、选型决策路径与三个常见反例

把前面四节的知识连起来，在收束本篇之前，我们还要补上 GPU 调度里最容易被低估的一块拼图：抢占与资源回收的真实代价，以及一套能直接拿去做方案评审的决策树。

前面我们已经提到过一个最底层的物理事实：**与可以被限流降速的 CPU 或能够做页回收的内存不同，GPU 显存是一种彻底不可压缩的资源。**

CPU 给少了，业务进程只是变慢、尾延迟拉高，但不会立刻死掉；GPU 显存一旦申请不到，内核或驱动层没有「挤一挤」的中间态，只会冷酷地抛出 `CUDA_ERROR_OUT_OF_MEMORY` 并终止进程。

这就直接决定了 GPU 集群里所有的回收手段本质上都只有一个动作——杀掉进程。

而杀掉一个 CPU 无状态微服务 Pod，代价可能只是重连几毫秒；杀掉一个已经连续跑了 30 个小时、每隔 6 小时才存一次 checkpoint 的大模型训练任务，最坏情况会瞬间扔掉过去 6 个小时的全部有效算力与真金白银的卡时费——要是提交脚本压根忘了写 checkpoint 保存逻辑，这一次抢占就意味着从头重来。

因此，在 GPU 调度里配置优先级（`PriorityClass`）和抢占时，有一条前提必须钉死：任何被允许进入「可抢占池」的任务，自身必须具备断点恢复能力。

对于那些只想排队靠前、不想把别人的长任务半路挤死的实验性训练作业，务必给它的 `PriorityClass` 配上 `preemptionPolicy: Never`，如下所示。

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: gpu-exp-high-queue-no-preempt
value: 50000
globalDefault: false
preemptionPolicy: Never
description: "排队靠前，但不抢占正在运行的长训练作业"
```

在这个定义里，`value: 50000` 让挂着该优先级的作业在待调度队列里排在低优开发作业前面，而 `preemptionPolicy: Never` 则关死了它半路踢人的权限，避免两个实验任务在共享集群里互相打断。

同时这里还要提醒一条极其反直觉的 Kubernetes 机制边界：**PDB（PodDisruptionBudget）根本保护不了调度器的抢占行为。**

因为 PDB 约束的是调用 Eviction API 的自愿中断（例如管理员做节点升级维护时的 `kubectl drain`），而 `kube-scheduler` 在触发高优抢占时走的是直接驱逐路径，完全绕开了 Eviction 接口；指望给没有 checkpoint 的长训练任务配一条 `minAvailable: 1` 的 PDB 来防抢占，在生产事故里已经验证过无数次是彻头彻尾的心理安慰。

更进一步讲，真正决定「要不要抢占某个低优任务」的合理判据，其实不应该是冷冰冰的优先级数字大小，而应该是「剩余损失对比」。

假如一个低优任务已经跑完了 90% 的进度、马上就要自然结束，或者它当前根本没有可用 checkpoint（或 checkpoint 间隔大于已跑时长），强行抢占它换来的收益仅仅是高优任务少等几十分钟，代价却是几小时算力全部清零，这笔账显然亏本。

反过来，刚启动还没产生有效进度的任务，或者无状态可快速重算的短评测作业，才是理想的抢占候选者；而对于长期占卡却没有任何 checkpoint 机制的任务，正确动作是先补齐保存能力，再把它纳入可抢占池。

由于原生 `kube-scheduler` 手里只有优先级数字这一根旋钮，这类结合进度与配额的精细回收逻辑，往往需要交给上层的批调度与队列控制器（详见 [[云原生/AI算力集群工程/06 多租户隔离与配额治理|多租户隔离与配额治理]] 与 [[云原生/AI算力集群工程/10 断点续训与故障演练|断点续训与故障演练]]）来协同承接。

下面，我把整篇内容的核心选型逻辑浓缩成了一棵按「任务类型 → 显存可预测性与通信需求 → 租户信任边界」逐层推进的决策树，下次团队评审新集群的 GPU 池规划时，你可以直接顺着图中分支走一遍。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    Q0{"1. 负载类型是什么？"} -->|"训练"| T1{"需要跨卡通信<br/>或弹性显存？"}
    T1 -->|"是"| E1["整卡独占节点池<br/>配合节点标签 / 拓扑感知或 DRA"]
    T1 -->|"否（单卡小模型）"| E2["整卡独占<br/>或固定规格时间片 / 切片"]

    Q0 -->|"推理"| P1{"显存上界可预估<br/>且规格稳定？"}
    P1 -->|"是"| M1["MIG 硬件固定切片<br/>按 profile 建独立节点池"]
    P1 -->|"否，或波谷极深"| P2{"是否涉及互不信任<br/>的多租户生产隔离？"}
    P2 -->|"是"| M2["MIG 切片或整卡独占<br/>宁可损耗也守住物理边界"]
    P2 -->|"否（内部可信池）"| P3["HAMi 库层配额 / MPS 并发<br/>或时间片共享"]

    Q0 -->|"开发调试"| D1{"是否有强故障隔离<br/>或合规要求？"}
    D1 -->|"是"| M3["MIG 小切片节点池"]
    D1 -->|"否"| D2["时间片共享<br/>严格限定在开发池与命名空间"]

    classDef ask fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef share fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class Q0,T1,P1,P2,D1 ask
    class E1,M1,M2,M3 safe
    class E2,P3,D2 share
```

图 5 按任务类型、显存弹性与租户边界选择 GPU 共享方案的决策树

如上图所示，走出这棵决策树之后，别急着直接下发 YAML，还有两道收尾核验绝对不能省。

第一道是检查监控归因——假如你选了时间片，就得提前接受容器级 DCGM 指标退化为卡级，并同步调整计量方案。

第二道是确认重配置代价——不管是修改 MIG 几何停整节点，还是调整时间片 `replicas` 重启插件 DaemonSet，都绝非「随时热改」的轻操作，节点池初始规划必须留出充足缓冲。

最后，我把线上最常见、也最容易在 PoC 阶段被掩盖的三个典型反例摊开讲一下，你可以对照着自查手头集群里有没有埋下同样的雷：

- 第一个反例是用时间片共享去扛多租户生产推理。PoC 阶段单租户跑着温和流量看不出毛病，一旦进生产遇到某个租户的大模型加载或突发请求吃光物理显存，同卡上其他租户的在线服务立刻随机报 OOM，而且哪怕 Pod 不断重启也恢复不了，只能果断迁回 MIG 节点池或按租户整卡独占。
- 第二个反例是在 MIG 节点池上硬跑需要弹性显存的训练任务。只要算法同学稍微调大一点 `batch_size` 或序列长度，任务就撞上固定切片的硬墙直接 OOM；想换个大一号的 profile，又得排队停掉整台节点的 GPU 负荷，结果日常调参彻底沦为维护窗口排班，正确路线只能是切回整卡独占加批调度整组分配。
- 第三个反例是指望原生 `kube-scheduler` 自动完成 NVLink 拓扑绑定。只要扩展资源还是 `nvidia.com/gpu: 8` 这个整数计数器，调度器就天然看不见卡间互联，8 卡训练经常被散落拆到两个 NVLink 域或跨 PCIe Switch，扩展效率直接腰斩；必须补上节点标签与 `nodeAffinity`、拓扑感知插件，或者在新建集群上启用 DRA 来表达真正的设备级拓扑约束。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 是如何通过 Device Plugin 的三段式交接把物理 GPU 抽象成整数资源的，拆解了整卡独占、MIG 硬件分区、HAMi 库层配额、MPS 并发执行与时间片共享各自在显存、算力和故障隔离维度上的真实边界，并算清了 MIG 固定切片损耗与重切分停整节点的生命周期代价。

回顾整条脉络，你只需要牢牢记住一句核心取舍原则：把一张卡切开这件事，本质上是在隔离强度、卡时利用率与运维复杂度这三项不可兼得的目标之间做平衡，正确顺序永远是先划定「这批任务能承受的最弱隔离底线」，再在合格方案里挑选利用率最高、变更代价可控的那一种。同时，随着 DRA（`resource.k8s.io/v1`）在 Kubernetes v1.34 迈向 GA，单节点和设备级的属性筛选与拓扑表达正在逐步摆脱扩展资源「只数整数」的历史包袱，而多卡训练里基于不可压缩资源和剩余损失的抢占原则——包括 PDB 保护不了调度器抢占这一硬边界——也必须在接入批调度之前就提前立住。

不过，哪怕我们已经把单台机器上的卡分得再清楚、挑得再精准，一旦面对几十台服务器协同运行的大规模分布式训练任务，原生 `kube-scheduler` 逐 Pod 绑定的调度模型依然会立刻陷入占卡死锁、队列堵塞与节点碎片困局。在下一篇文章 [[云原生/AI算力集群工程/05 拓扑感知与批调度——Gang Scheduling、Volcano 与 Kueue|拓扑感知与批调度]] 中，我就带你继续向上走一层，深入拆解 Gang Scheduling、Volcano 与 Kueue 是如何在集群层面接管整组任务调度、队列公平性与跨机拓扑感知的。

## 参考资料

1. Kubernetes Official Documentation, *Device Plugins*: https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/
2. Kubernetes Official Documentation, *Resource Management for Pods and Containers*: https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/
3. Kubernetes Blog, *Kubernetes 1.26: Device Manager graduates to GA*: https://kubernetes.io/blog/2022/12/19/devicemanager-ga/
4. Kubernetes Official Documentation, *Control Topology Management Policies on a Node*: https://kubernetes.io/docs/tasks/administer-cluster/topology-manager/
5. Kubernetes Official Documentation, *Dynamic Resource Allocation*: https://kubernetes.io/docs/concepts/scheduling-eviction/dynamic-resource-allocation/
6. NVIDIA GPU Operator Documentation, *Time-Slicing GPUs in Kubernetes* & *GPU Operator with MIG*: https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html
7. NVIDIA Documentation, *Multi-Instance GPU User Guide* & *CUDA Multi-Process Service*: https://docs.nvidia.com/datacenter/tesla/mig-user-guide/index.html
8. HAMi Documentation, *设备资源隔离与配置文件下发设计*: https://project-hami.io/zh/docs/key-features/device-resource-isolation
