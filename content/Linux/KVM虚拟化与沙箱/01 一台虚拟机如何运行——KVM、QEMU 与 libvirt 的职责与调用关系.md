---
title: "01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系"
date: 2026-12-21
tags: [Linux, KVM, 虚拟化, 内核]
keywords: [KVM, QEMU, libvirt, /dev/kvm, ioctl, KVM_RUN, VM Entry, VM Exit, vCPU, domain XML, virtio, vhost, QMP, EPT, NPT, ioeventfd, irqfd]
aliases: [一台虚拟机如何运行, KVM、QEMU 与 libvirt 的职责与调用关系, KVM 虚拟化架构]
---

# 01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系

**摘要：**

在前面的文章里，我们沿着进程、内存、文件系统与网络，把 Linux 这台机器的内部机制逐层拆开看过；而在今天这篇文章里，视角要反过来：让 Linux 自己成为一台计算机的底座，在它上面再运行一台完整的虚拟机。你在宿主机上敲下 `virsh start`，看到的只是命令返回，背后却是 libvirt 把一份 domain XML 翻译成 QEMU 的启动参数，QEMU 拉起进程与 vCPU 线程，再通过 `/dev/kvm` 上的 ioctl 把 CPU 执行交给内核里的 KVM 模块；我会用进程视图、KVM 接口与 QMP 命令作为材料，把这三个角色的分工讲清楚，接下来沿着这条调用链，先讲清三个角色各自解决什么问题、边界在哪里，再拆开 vCPU 线程的 `KVM_RUN` 循环、控制路径与数据路径的分工，最后落到宿主机侧的观测入口、常见误判与版本边界，并把启动失败与运行中卡顿两类现场案例放回调用链，说明每一层失败时会在哪里留下证据。读完之后，你应当能够回答两个问题：一台虚拟机在宿主机上究竟以什么形态存在，以及当它变慢时，应该先去哪一层找证据。

## 从进程列表里的一串线程说起：一台虚拟机为什么需要三个角色

在前面的文章里，我们沿着 [[Linux/00 Linux 全景导览|Linux 全景导览]] 给出的学习路径，把进程调度、内存管理、文件系统与网络协议栈这些子系统逐个拆开看了一遍，而今天这篇文章要做的，是把这些子系统反过来当作一台虚拟机的运行底座：让 Linux 内核扮演 hypervisor，在它上面再跑起一台拥有独立 CPU、内存与设备的计算机。

要理解一台虚拟机怎样运行，最直接的入口不是虚拟化的发展史，而是宿主机上的进程列表：你在一台跑着 KVM 的宿主机上执行 `ps`，看到的不是某个名叫 virtual machine 的进程，而是一个名字很长的 `qemu-system-x86_64`（有的发行版上叫 `qemu-kvm`）进程，它下面挂着一串线程。

```bash
$ ps -eo pid,ppid,comm,args | grep -E 'qemu|libvirt' | grep -v grep
 18432     1 qemu-system-x86 /usr/bin/qemu-system-x86_64 -name guest=vm01,debug-threads=on -S ...
  1201     1 libvirtd       /usr/sbin/libvirtd
```

可以看到，虚拟机在宿主机上的直接实体是 QEMU 进程，libvirt 则是另一个常驻进程，两者之间通过本地 socket 与 QMP 通信；不过仅凭进程列表，你还看不出这台虚机为什么既能跑得接近原生速度，又能被 `virsh` 这样的工具统一管理，因为执行、模拟与管理这三件事被拆给了三个不同的角色。

这三个角色可以先用一句话记住分工：libvirt 负责把一台虚拟机描述成可管理的对象，QEMU 负责把 CPU 之外的设备与生命周期做出来，KVM 负责把 Guest 的 CPU 执行与内存访问交给硬件虚拟化能力。

你可能会问，这三件事为什么不能由一个程序全部做完？原因既有历史也有工程约束：在没有硬件虚拟化支持的年代，x86 的特权指令无法在 Guest 里安全地直接执行，虚拟化只能靠二进制翻译或半虚拟化改造来绕行，直到 Intel VT-x 与 AMD-V 出现，硬件才提供了 VMX 与 SVM 这类进入和退出 Guest 的机制。

在 2005 年之前，x86 上的虚拟化方案大致有两条路：VMware 用二进制翻译动态改写 Guest 代码，把敏感指令替换成对 VMM 的调用；Xen 则通过修改 Guest 内核、让 Guest 主动配合完成特权操作，也就是半虚拟化；两种方案都能工作，但前者实现复杂，后者要求 Guest 有专门的内核支持，这解释了为什么硬件辅助虚拟化出现后，主流方案很快收敛到 VMX/SVM 这条路上。

硬件能力出现后，内核需要有人把它封装成稳定、可复用的接口，于是 KVM 作为 Linux 内核模块出现，并在 2.6.20 版本进入主线；用户态需要有人把磁盘、网卡、中断控制器这些设备模型做全，于是 QEMU 从纯软件模拟器演变成 KVM 的用户态搭档；上层需要一套不依赖具体虚拟化实现的管理语义，于是 libvirt 提供了统一的 API 与 XML 描述。

具体来看，libvirt 是一套管理接口与对象模型，它把域（domain）、网络、存储池、接口这些资源抽象成统一 API，并定义一份 domain XML 来描述 CPU、内存、磁盘、网卡与图形设备；它本身不实现虚拟化，所以既能驱动 QEMU/KVM，也能驱动 Xen 等其他后端。

libvirt 的对象模型也不止域这一种：存储池、存储卷、虚拟网络、快照、接口与节点设备都先在 libvirt 层被命名、校验与持久化，再交给底层驱动去执行；这让 OpenStack 这样的平台不必直接拼 QEMU 参数，只用 Domain XML 与 libvirt API 就能描述一次创建请求，代价是平台能用的能力受 libvirt 暴露的接口限制。

QEMU 是用户态的虚拟机监视器（VMM），它在自己的进程里创建 vCPU 线程、分配 Guest 内存、模拟主板与各种外设，并在需要时通过 `/dev/kvm` 进入内核；没有开启 KVM 加速时，它也能用 TCG 做纯软件二进制翻译，只是慢得多。

KVM 是 Linux 内核里的虚拟化模块，它通过字符设备 `/dev/kvm` 向用户态暴露一组 ioctl，负责创建虚拟机与 vCPU、注册内存槽、执行 VM Entry 与处理 VM Exit；它提供的是执行 CPU 指令与两阶段地址翻译的机制，而不是一套完整的设备模型或管理接口。

需要明确的是，KVM 并不是一个独立运行在裸机上的 hypervisor，它把自己插进 Linux 内核，让宿主 Linux 同时承担内核调度、内存管理与驱动；所以宿主机上的进程、文件缓存、网络中断同样会与虚机争抢资源，这也决定了虚拟化的性能问题往往不是 KVM 一个模块的问题，而是宿主内核整体的问题。

**libvirt 负责说清楚要一台什么样的机器，QEMU 负责把这台机器搭出来，KVM 负责让它跑得快。**

把三者的位置、职责与常用观测入口放在同一张表里对照之后，你会发现它们的分界线比组件名称更重要，因为组件可以替换，职责却不会消失。

| 角色 | 位置 | 核心职责 | 不负责 | 常用入口 |
| :--- | :--- | :--- | :--- | :--- |
| libvirt | 用户态守护进程 | 统一 API、domain XML、生命周期 | 指令执行与设备数据面转发 | `virsh`、libvirt API |
| QEMU | 用户态进程 | vCPU 线程、设备模型、内存与迁移 | 硬件虚拟化执行与资源调度 | 进程与线程、QMP |
| KVM | Linux 内核模块 | VM Entry/Exit、内存虚拟化 | 完整设备模拟与虚机管理 | `/dev/kvm`、KVM tracepoint |

这张表里最值得记住的是「不负责」一列：KVM 不模拟磁盘和网卡，QEMU 不决定一台虚机应该被调度到哪台宿主机，libvirt 不参与 Guest 的每一次 I/O 转发；也正因为职责被切开，三者才能独立演进。

这种拆分让三者可以分别替换：Firecracker、Cloud Hypervisor 这类轻量 VMM 可以替代 QEMU 承担设备与生命周期管理，OpenStack 的 Nova 可以通过 libvirt 间接管理虚机，也可以对接其他驱动；反过来，KVM 也可以脱离 QEMU 被用户态程序直接调用，只要它按 `/dev/kvm` 的 ioctl 契约创建 VM 与 vCPU、注册内存并循环执行 `KVM_RUN` 即可。

把 KVM 放在虚拟化光谱里看，Xen 与 VMware ESXi 是直接运行在硬件上的 Type 1 hypervisor，Hyper-V 在启用后也接管宿主机的硬件资源。KVM 则寄宿在 Linux 内核里，把宿主 Linux 变成 hypervisor，所以它既能复用 Linux 的调度器、内存管理与设备驱动，也意味着宿主机的负载会与虚机共享同一套内核资源。

容器与虚拟机经常被放在一起比较，它们的根本差别在于隔离边界落在哪一层：容器通过 namespace 与 cgroup 约束普通进程的视图与资源，共享宿主内核；虚拟机通过硬件虚拟化让 Guest 运行自己的内核，隔离强度更高，但启动与 I/O 路径更长，两者并不是互斥选项，在虚机里跑容器就是常见的组合。

如果你在 OpenStack 或 GPU 集群里接触过虚机，可以把这套对应关系记成：Nova 决定把实例放到哪台宿主机，libvirt 负责在那台宿主机上把实例描述与启动起来，QEMU 与 KVM 负责实例实际运行时的设备与执行，平台侧的完整链路可以参考 [[云原生/OpenStack/03 虚拟化地基——KVM、QEMU 与 libvirt|OpenStack 虚拟化地基]]。

MicroVM 路线则把 QEMU 这一层的设备模型压缩到最小，只保留启动必需的控制台、时间与块设备，用更少的模拟设备换取更小的攻击面与更快的启动速度，这也是 [[LLM/Agent沙箱技术/04 KVM 与硬件虚拟化——MicroVM 隔离的硬件基石|KVM 与硬件虚拟化]] 讨论的安全沙箱基础。

把三个角色以及它们在 Guest 执行循环里的位置画成一张图，就能直观看到控制面与执行面是如何衔接的，也能看出为什么 KVM 并不等同于整台虚拟机。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    M["运维与上层平台<br/>virsh / OpenStack / libvirt API"] --> L["libvirt<br/>domain XML 与生命周期"]
    L --> Q["QEMU 进程<br/>设备模型与 vCPU 线程"]
    Q -->|"ioctl KVM_RUN"| K["KVM 内核模块<br/>VM Entry 与 VM Exit"]
    K -->|"Guest 指令执行"| G["Guest vCPU<br/>Guest OS 与应用"]
    G -->|"VM Exit"| K
    Q --> D["虚拟设备与后端<br/>virtio / vhost / VFIO"]
    D --> G
    classDef ctl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef exec fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef dev fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class M,L,Q ctl
    class K,G exec
    class D dev
```

如上图所示，libvirt 与上层平台位于最外侧，负责把人的操作变成 XML 与 API 调用；QEMU 进程夹在中间，一边管理设备与线程，一边通过 ioctl 把 vCPU 交给 KVM；KVM 与硬件则构成 Guest 指令执行的内环，Guest 每次需要宿主机介入时都会从这个环里退出再重新进入，后面几篇文章讨论的开销与观测，几乎都围绕这个环展开。

## domain XML 与 libvirt：声明式接口怎样落到 QEMU 参数

在三个角色里，libvirt 最容易被误解成「只是包了一层命令行」的薄壳，但它真正提供的是一套声明式的对象模型：运维和平台不直接拼 QEMU 的几十个参数，而是提交一份描述期望状态的 domain XML，再由 libvirt 决定怎样把它翻译成进程、设备与资源。

你可以先用 `virsh dumpxml` 查看一台正在运行的虚机，再把其中与性能无关的字段删掉，剩下的骨架就是一份最小可读的 domain XML，它描述了 CPU 与内存的大小、机器的类型、磁盘与网卡挂在哪个后端上。

```xml
<domain type='kvm'>
  <name>vm01</name>
  <memory unit='KiB'>4194304</memory>
  <vcpu placement='static'>4</vcpu>
  <cpu mode='host-passthrough'/>
  <os>
    <type arch='x86_64' machine='q35'>hvm</type>
  </os>
  <devices>
    <emulator>/usr/bin/qemu-system-x86_64</emulator>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/var/lib/libvirt/images/vm01.qcow2'/>
      <target dev='vda' bus='virtio'/>
    </disk>
    <interface type='bridge'>
      <source bridge='br0'/>
      <model type='virtio'/>
    </interface>
  </devices>
</domain>
```

这份 XML 里有三个字段值得先记住：`<domain type='kvm'>` 指明后端虚拟化实现是 KVM，`<emulator>` 指明由哪个 QEMU 可执行文件来跑这台虚机，`<os>` 里的 `machine='q35'` 则锁定了主板芯片组与设备拓扑模型。

CPU 与内存的声明看上去最简单，却也是后续性能文章的主角：`<vcpu>` 里的 4 表示向 Guest 呈现 4 个 vCPU，`<memory>` 里的 4194304 KiB 表示初始内存大小为 4GiB，而 `<cpu mode='host-passthrough'>` 则把宿主机 CPU 的特性直接暴露给 Guest，省去一遍指令集过滤却也让迁移时的 CPU 兼容性成为需要单独考虑的问题。

与 CPU 模型相关的还有机器类型：`machine='q35'` 看起来只是指定了芯片组，实际上 QEMU 会把它映射到一个带有版本号的机器类型（如 `pc-q35-8.2`），不同 QEMU 版本对同一别名的默认映射可能变化；生产环境里把机器类型钉到具体版本，可以避免升级 QEMU 后设备拓扑或 ACPI 表悄悄变化，这一点与容器镜像钉版本是同一个道理。

磁盘与网卡的声明则决定了数据路径的起点：`bus='virtio'` 与 `model type='virtio'` 表示 Guest 侧使用半虚拟化驱动，而不是让 QEMU 逐字节模拟一块 IDE 磁盘或 e1000 网卡；`type='bridge'` 与 `<source bridge='br0'/>` 则说明网卡在宿主机侧接到哪个网桥，这套配置最终会变成 QEMU 命令行里的 `-drive`、`-device` 与 `-netdev` 参数。

在排查配置漂移时，`virsh dumpxml` 默认输出的是当前运行时 XML，`virsh dumpxml --inactive` 输出的是持久化的期望配置，两者在热插拔设备或在线调整内存后可能不一致；`virsh edit` 会打开临时 XML 并按域定义校验后重新提交，但很多字段只有在虚机关机状态下才能修改，改动前先确认自己改的是期望配置还是正在生效的运行时配置。

这份 XML 描述的是一台虚机的期望状态，而不是它此刻的运行状态：虚机是在运行、暂停还是已经关闭，由 libvirt 的域状态来回答；把期望状态与实际状态分开，是使用 libvirt 时最重要的心智模型。

**domain XML 是这台虚拟机的期望状态，QEMU 进程才是它的运行时实体。**

那么，这份 XML 是怎样变成 QEMU 进程的？libvirt 提供了 `virsh domxml-to-native qemu-argv` 命令，可以把 XML 直接翻译成对应的 QEMU 启动参数，方便你在排查启动失败时对照。

```bash
$ virsh domxml-to-native qemu-argv /etc/libvirt/qemu/vm01.xml
/usr/bin/qemu-system-x86_64 -name guest=vm01,debug-threads=on \
  -machine pc-q35-8.2,accel=kvm,usb=off,dump-guest-core=off \
  -cpu host -smp 4,sockets=1,cores=4,threads=1 -m 4096 \
  -drive file=/var/lib/libvirt/images/vm01.qcow2,if=none,id=drive-virtio-disk0 \
  -device virtio-blk-pci,drive=drive-virtio-disk0 \
  -netdev tap,fd=27,id=hostnet0,vhost=on \
  -device virtio-net-pci,netdev=hostnet0,id=net0 \
  -S -qmp unix:/var/run/libvirt/qemu/vm01.monitor,server=on,wait=off
```

可以看到，XML 里每一项声明最终都落成了 QEMU 的命令行参数：`accel=kvm` 让 QEMU 打开 KVM 加速，`-cpu host` 与 `-smp 4` 决定 vCPU 的呈现方式，`virtio-blk-pci` 与 `virtio-net-pci` 决定设备模型，`vhost=on` 则把网卡的数据面交给内核里的 vhost-net 后端；末尾的 `-S` 让 QEMU 先以暂停状态启动，等 libvirt 把设备与监控通道准备好后再通过 QMP 发送 `cont` 命令，这也是为什么虚机的启动时间里有一部分并不花在 Guest 引导上。

libvirt 本身以守护进程提供本地与远程连接，连接串决定了你看到的是哪一套对象：`qemu:///system` 对应系统级虚机，配置与镜像通常位于 `/etc/libvirt/qemu` 与 `/var/lib/libvirt/images`，需要特权访问 `/dev/kvm` 与网络设备；`qemu:///session` 对应当前用户的会话级虚机，权限与网络能力都受限制，适合开发测试。

早期 libvirt 由一个 `libvirtd` 守护进程统一承载所有驱动，从 7.3 版本开始逐步拆成 `virtqemud`、`virtnetworkd`、`virtstoraged` 等模块化守护进程，但 Connection URI 与 XML 语义保持不变；所以你在不同发行版上看到进程名不同，不代表模型变了，排查时先确认自己连的是 system 还是 session、连的是本机还是远端。

当你从远端通过 `qemu+ssh://root@node01/system` 连接时，libvirt 会把本地 API 调用经 SSH 通道转给远端守护进程，最后在远端的 QEMU 进程上落地；因此同一台虚机在 `qemu:///system` 与 `qemu:///session` 下可能有不同的对象视图，而日志与统计永远属于守护进程所在的宿主机，别把本地连接的统计当成远端的现场数据。

生命周期是 libvirt 最常用的能力，也是最容易与「虚机坏了」混淆的地方：`virsh define` 把 XML 登记为持久配置，`virsh start` 创建运行时域，`virsh suspend` 暂停 vCPU，`virsh resume` 恢复，`virsh shutdown` 向 Guest 发送 ACPI 关机请求，`virsh destroy` 则直接终止 QEMU 进程；当虚机停在 paused 状态时，先用 `virsh domstate --reason` 看清楚原因，再决定是恢复还是清理。

libvirt 的域状态并不只有 running 与 shut off 两个值：blocked 表示域在等待资源或锁，paused 表示 vCPU 被暂停，in shutdown 表示关机流程正在进行，crashed 表示 QEMU 进程异常退出，pmsuspended 表示 Guest 进入了睡眠挂起；尤其要注意 paused 不一定等于人为 suspend，Guest 内的 I/O 错误、磁盘锁丢失或者迁移过程中的故障都可能让域停在 paused，排查时用 `virsh dominfo` 与 `virsh domstate --reason` 一起看，比只看列表里的状态列更可靠。

平时最常用的 `virsh list --all` 会把运行域与关机域列在一起，输出里的 `Id` 是 libvirt 为运行域分配的临时编号，虚机关机后 Id 消失、只保留 Name，所以自动化脚本应当按 Name 或 UUID 定位虚机，而不是依赖会变化的 Id。

```bash
$ virsh list --all
 Id   Name        State
------------------------------
 3    vm01        running
 -    vm02        shut off
```

列表里的 `State` 来自 libvirt 的域状态机，`running` 只说明 QEMU 进程与 vCPU 在跑，并不说明 Guest 内部的操作系统已经完成引导；判断 Guest 是否可用，要结合 QMP 查询、串口与 Guest 内的监控，而不是只看 `virsh list` 这一列。

libvirt 的抽象同样有边界：它只把通用的虚拟化能力抽象出来，QEMU 某些新特性、特定设备的调优参数或者调试命令，可能要通过 `<qemu:commandline>` 追加参数，或者绕到 QMP 与 HMP 直接查询；直连 QMP 做只读诊断通常问题不大，但如果绕过 libvirt 修改虚机状态，libvirt 记录的状态就会与真实进程脱节，下一次 `virsh` 操作就可能失败或误判，这就是为什么诊断可以直连、变更必须走受管接口。

domain XML 还可以声明 CPU 拓扑、绑核与内存大页，比如 `<cputune>` 里的 `<vcpupin>` 把 vCPU 线程绑定到指定物理核，`<memoryBacking>` 里的 `<hugepages>` 指定 2MiB 或 1GiB 大页。这些字段在 XML 里只是几行声明，落到 QEMU 命令行却会变成 `-smp` 拓扑、`-object` 内存后端与线程亲和设置，后面的性能文章会反复回到这些配置上。

libvirt 还支持快照与镜像卷管理，这些对象同样属于控制路径：一次快照操作要暂停或冻结 Guest、在 QEMU 块层创建内部或外部快照、更新 domain XML 中的磁盘后端，再恢复 Guest。如果快照耗时很长，业务可能感受到一次短暂的停顿，这属于控制操作与数据路径耦合的典型例子，而不是虚机性能退化。

**libvirt 不在数据路径上，它负责把声明翻译成 QEMU 能执行的参数与动作。**

## QEMU 的线程家族与 KVM_RUN：vCPU 是怎样跑起来的

理解了 libvirt 的声明层，我们把视角往下移一层，打开 QEMU 进程看它内部到底有哪些线程在跑：一台虚机的 vCPU、主循环、I/O 线程以及各种后端线程，都会出现在宿主机的线程视图里，而它们的命名和数量会随 QEMU 版本、设备配置与加速方式变化。

```bash
$ ps -T -p 18432 -o tid,comm,pcpu,stat
  TID COMMAND         %CPU STAT
18432 qemu-system-x86  0.3 Ssl
18436 CPU 0/KVM       97.8 R
18437 CPU 1/KVM       96.4 R
18438 CPU 2/KVM       95.9 R
18439 CPU 3/KVM       94.7 R
18440 worker           0.2 S
```

```bash
$ ls -l /proc/18432/fd | grep -E 'kvm|anon'
lrwx------ 1 root root 64 Dec 21 10:00 7 -> /dev/kvm
lrwx------ 1 root root 64 Dec 21 10:00 12 -> anon_inode:kvm-vm
lrwx------ 1 root root 64 Dec 21 10:00 13 -> anon_inode:kvm-vcpu:0
lrwx------ 1 root root 64 Dec 21 10:00 14 -> anon_inode:kvm-vcpu:1
```

可以看到，4 个 vCPU 各占一个名为 `CPU N/KVM` 的线程，而主线程和 worker 线程只占很小的 CPU；`/proc/<pid>/fd` 里的 `/dev/kvm`、`kvm-vm` 与 `kvm-vcpu:N` 则暴露了 QEMU 与 KVM 的接口关系，打开 `/dev/kvm` 得到系统级句柄，`KVM_CREATE_VM` 返回虚拟机句柄，`KVM_CREATE_VCPU` 返回每个 vCPU 的句柄。

**从宿主机看，一台虚拟机就是一个 QEMU 进程里的若干线程，加上一组指向 KVM 的文件描述符。**

QEMU 里的线程并不是都干同一件事：主循环线程负责事件分发、QMP 命令处理与一部分默认设备 I/O，每个 vCPU 线程只负责执行自己的 Guest 代码，I/O 线程池或 iothread 负责块设备与异步 I/O，vhost 与 vhost-user 后端则把网卡或磁盘的数据面进一步搬出主循环；如果所有设备 I/O 都挤在主循环里，一个慢设备就可能拖住整个虚机的事件处理。

QEMU 的主循环基于事件驱动模型，它同时监听 QMP socket、定时器、文件描述符与设备信号，几乎所有的设备管理请求都通过主循环分发；默认情况下，vCPU 线程遇到 MMIO 退出后会在自己的上下文里直接调用设备模型处理一部分请求，但涉及块层 I/O、网络收包或需要等待外部事件的路径会被交给主循环或 I/O 线程，这也是压测时主循环线程 CPU 飙升的常见原因。

如果 QEMU 没有拿到 `/dev/kvm` 或者显式指定了 `-accel tcg`，vCPU 线程的名字会变成 `CPU N/TCG`，执行方式也变成逐条指令的二进制翻译；TCG 的价值在于跨架构模拟与调试，比如在 x86 上模拟 arm64 虚机，或者在没有虚拟化扩展的环境里跑测试，但它的执行路径完全在用户态，性能与 KVM 不在一个层级，排障时看到 TCG 线程名要先确认是不是加速配置根本没有生效。

vCPU 线程的核心循环非常简单，它反复调用 `KVM_RUN`，每返回一次就处理一次退出原因，再进入下一次运行；用 C 伪代码把一个最小 VMM 的骨架写出来，你会发现 QEMU 的 CPU 执行部分其实就藏在这几十行逻辑里。

```c
/* 最小 VMM 骨架：省略寄存器、CPUID 与中断控制器初始化 */
int kvm = open("/dev/kvm", O_RDWR | O_CLOEXEC);
int vm  = ioctl(kvm, KVM_CREATE_VM, 0);

struct kvm_userspace_memory_region mem = {
    .slot             = 0,
    .guest_phys_addr  = 0,
    .memory_size      = 1UL << 30,
    .userspace_addr   = (unsigned long)guest_mem,
};
ioctl(vm, KVM_SET_USER_MEMORY_REGION, &mem);

int vcpu = ioctl(vm, KVM_CREATE_VCPU, 0);
struct kvm_run *run = mmap(NULL, ioctl(kvm, KVM_GET_VCPU_MMAP_SIZE, 0),
                           PROT_READ | PROT_WRITE, MAP_SHARED, vcpu, 0);

for (;;) {
    ioctl(vcpu, KVM_RUN, 0);
    switch (run->exit_reason) {
    case KVM_EXIT_IO:   handle_pio(run);  break;
    case KVM_EXIT_MMIO: handle_mmio(run); break;
    case KVM_EXIT_HLT:  /* Guest 执行 hlt，等待中断 */ break;
    default:            /* 交给上层决定如何处理 */ break;
    }
}
```

上面这段代码省略了寄存器初始化、CPUID 设置与中断控制器配置，但保留了 KVM 接口的全部主干：先打开 `/dev/kvm` 创建 VM，再用 `KVM_SET_USER_MEMORY_REGION` 把一段宿主机内存注册成 Guest 的物理内存槽，然后用 `KVM_CREATE_VCPU` 创建 vCPU 并把 vcpu fd 映射出 `kvm_run`，最后在循环里调用 `KVM_RUN`；`kvm_run` 是一块内核与用户态共享的页，KVM 在退出时把 `exit_reason` 与本次退出的参数写进去，QEMU 读完后再决定怎样处理。

在真正的 VMM 里，`KVM_CREATE_VM` 之后、`KVM_CREATE_VCPU` 之前还要完成一串配置：通过 `KVM_CHECK_EXTENSION` 探测内核是否支持某能力，用 `KVM_SET_TSS_ADDR` 与 `KVM_CREATE_IRQCHIP` 建立内核内中断控制器，用 `KVM_SET_USER_MEMORY_REGION` 注册内存槽，再用 `KVM_SET_CPUID2` 与 `KVM_SET_SREGS` 设置初始寄存器状态；不同架构的初始化顺序不同，但「打开设备、创建 VM、配置内存与中断、创建 vCPU、映射 kvm_run、循环 KVM_RUN」这条主干是一致的。

那么，`KVM_RUN` 究竟让 CPU 做了什么？在 x86 上，KVM 把 Guest 的寄存器与状态写进 VMCS（AMD 平台上是 VMCB），执行 VM Entry 让 CPU 从宿主机态切换到 Guest 态；Guest 继续执行指令，直到遇到一个需要宿主机介入的事件，CPU 保存 Guest 状态并执行 VM Exit 回到 KVM，由 KVM 判断这个退出是在内核里就能处理掉，还是需要返回用户态交给 QEMU。

退出的来源决定了虚拟化的开销结构，常见的来源包括 I/O 端口与 MMIO 访问、内存访问触发的 EPT/NPT 缺页、CPUID 与 MSR 等敏感指令、外部中断与定时器、HLT 空闲指令以及 Guest 主动发起的关机或休眠请求；其中一部分可以在内核态直接处理并重新进入 Guest，另一部分必须以 `KVM_EXIT_IO`、`KVM_EXIT_MMIO`、`KVM_EXIT_HLT` 等退出原因返回 QEMU，由设备模型或主循环接手。

`KVM_RUN` 只在一些情况下返回用户态：Guest 进行 I/O 端口或 MMIO 访问、触发需要 QEMU 处理的事件、收到信号、或者 Guest 关机；对于 HLT、PAUSE 这类等待指令，是否返回用户态取决于内核能力与用户态配置，所以你在 tracepoint 里看到的退出原因分布，与内核配置和 QEMU 版本直接相关，不能拿一份老版本的采样结果去推断新版本的行为。

当 QEMU 需要中断一个正在 `KVM_RUN` 里等待的 vCPU 时，它可以先设置 `kvm_run` 里的 `immediate_exit` 标志并给 vCPU 线程发信号，让 `KVM_RUN` 以 `EINTR` 返回用户态，再在用户态决定是暂停、迁移还是注入事件；这也是 QMP 的 `stop` 命令能够快速让 vCPU 停下来的原因之一，说明 vCPU 线程的「进入内核」并不是不可打断的黑盒。

**每次从 Guest 退回用户态的 KVM_RUN 返回，本质上都对应一次 VM Exit 或外部打断，虚拟化的开销可以近似看成退出频率乘以单次退出成本。**

硬件虚拟化的演进很大程度上就是在同时压低这两个量：EPT 与 NPT 用硬件完成 Guest 物理地址到宿主机物理地址的二级翻译，省掉了软件维护影子页表的开销；VPID 与 ASID 让不同 vCPU 的 TLB 条目带上标签，减少 VM Entry 与 Exit 之间的 TLB 刷新；APICv、posted interrupt 与 MSI-X 让中断可以直接投递给 Guest，少绕一圈用户态；KVM 还提供 `KVM_CAP_X86_DISABLE_EXITS` 这类能力，允许把部分 HLT、PAUSE、MWAIT 退出关掉，把等待时间留给调度器处理。

内存这一侧的机制也需要先建立一个轮廓：Guest 里看到的虚拟地址先经过 Guest 页表变成 Guest 物理地址，再经过 EPT/NPT 变成宿主机物理地址；QEMU 通过 `KVM_SET_USER_MEMORY_REGION` 注册的内存槽负责把 Guest 物理地址对应到 QEMU 的宿主机虚拟地址，KVM 在第一次访问某个页时触发缺页，把宿主机物理页建立进二级页表，这也是为什么虚机刚启动或刚迁移完时内存相关的退出会明显增多。

内存槽是一个很关键的对象：它把一段 Guest 物理地址区间与一段宿主机虚拟地址绑定起来，KVM 在 EPT 缺页、DMA 映射、脏页记录和迁移时都要通过它找到对应的宿主机页；QEMU 在虚机启动时并不会立刻把全部 Guest 内存都锁进物理页，只有 Guest 访问到某个页触发缺页时，KVM 才会建立二级页表项，等到热迁移需要统计脏页时，又会通过写保护或脏页环记录每一个被写过的页。

关于内存还有两个容易混淆的点：KSM（Kernel Samepage Merging）会把内容相同的匿名页合并成一份写时复制页，用 CPU 扫描换来内存节省，代价是页扫描开销与被合并页的写入开销；THP（透明大页）与 hugetlbfs 则通过更大的页减少 EPT/TLB 项数量，但可能带来内存碎片与分配延迟。这些选择会在 [[Linux/KVM虚拟化与沙箱/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]] 里展开，这里只需要记住它们都发生在 KVM 内存槽与二级页表的背后。

vCPU 拓扑也是同等重要的细节：`-smp 4,sockets=2,cores=2,threads=1` 与 `-smp 4,sockets=1,cores=4,threads=1` 在宿主机看来都是 4 个 vCPU 线程，但 Guest 内核看到的 NUMA 节点、SMT 兄弟关系与缓存拓扑不同，调度策略与锁竞争行为也可能随之变化。如果宿主机开启了超线程，把 vCPU 拓扑与物理拓扑对齐通常比简单地多给 vCPU 更有意义。

我们在后面还会反复回到这个结构：vCPU 线程在宿主机调度器眼里就是一个普通线程，它能不能及时拿到 CPU、会不会被别的线程抢占、退出后处理得够不够快，都会直接表现为 Guest 内部的延迟，而内存槽、页表与设备队列的细节，会在 [[Linux/KVM虚拟化与沙箱/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]] 与 [[Linux/KVM虚拟化与沙箱/04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列|virtio 与 vhost]] 里继续展开。

把 vCPU 线程的循环画出来，`KVM_RUN`、VM Entry、VM Exit 与用户态设备处理之间的关系就很容易看清楚，也能理解为什么「退出频率」是讨论虚拟化性能时绕不开的变量。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["QEMU vCPU 线程调用 ioctl KVM_RUN"] --> B["KVM 执行 VM Entry<br/>CPU 从宿主机态切入 Guest 态"]
    B --> C["Guest 执行指令"]
    C -->|"继续执行"| C
    C -->|"触发 VM Exit"| D["KVM 处理退出<br/>填充 kvm_run.exit_reason"]
    D -->|"内核内处理完直接重入"| A
    D -->|"KVM_EXIT_IO / MMIO / HLT 等"| E["返回 QEMU 用户态"]
    E --> F["vCPU 线程分发到设备模型<br/>或主循环与 I/O 线程"]
    F --> A
    classDef k fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef g fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class A,E,F q
    class B,D k
    class C g
```

从上图不难看出，vCPU 线程并不是一直在用户态跑，它把绝大多数时间花在 `KVM_RUN` 里，只有遇到设备访问、I/O 或需要用户态决策的退出时才回到 QEMU；因此，优化虚拟化性能的方向也只有两类，要么让 Guest 少触发退出，要么让每次退出被更快地处理掉，前者靠硬件特性、大页与中断虚拟化，后者靠 virtio、vhost 与更轻的设备模型。

## 控制路径与数据路径：一份 XML 到一条指令要走多远

讲清楚三个角色和 vCPU 循环之后，我们回到一次完整的启动过程，把「控制路径」与「数据路径」分开看：控制路径负责创建、启动、暂停、迁移和查询这类低频管理操作，数据路径负责虚机运行时的指令执行、内存访问、设备 I/O 与中断投递，两条路径虽然都经过 QEMU，但瓶颈来源完全不同。

先看控制路径：当你在宿主机上执行 `virsh start vm01`，`virsh` 客户端先通过本地 Unix socket 连接 libvirt 守护进程，把启动请求与域名称发过去，libvirt 找到对应的 domain XML，校验资源、准备磁盘与网络后端、设置 cgroup 与安全标签，然后按 XML 生成 QEMU 命令行并拉起进程。

把 `virsh start` 从客户端到 KVM 的调用顺序画成时序图，可以看到 libvirt、QEMU 与 KVM 各自在什么时刻介入，以及为什么控制路径的耗时并不等于 Guest 的启动耗时。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as 用户与平台
    participant L as libvirt 守护进程
    participant Q as QEMU 进程
    participant K as KVM 内核模块
    U->>L: virsh start vm01 或 libvirt API
    L->>L: 解析 domain XML 并校验设备和资源
    L->>Q: 拉起进程并传入生成的命令行
    Q->>K: open /dev/kvm 与 KVM_CREATE_VM
    Q->>K: KVM_SET_USER_MEMORY_REGION 注册内存槽
    Q->>K: KVM_CREATE_VCPU 并 mmap kvm_run
    Q->>Q: 初始化设备后端与 QMP 监听
    L->>Q: 通过 QMP 发送 cont 让 vCPU 运行
    Q->>K: vCPU 线程循环执行 KVM_RUN
    Q-->>L: 汇报 QMP 事件与状态变化
    L-->>U: 返回域状态与操作结果
```

如上图所示，libvirt 在这一过程中扮演的是编排者：它先把进程拉起来，让 QEMU 打开 `/dev/kvm`、创建 VM、注册内存槽与 vCPU，再通过 QMP 把暂停的 vCPU 放行；从这一刻起，控制路径的使命基本结束，后续虚机运行时的每一次指令执行都不再经过 libvirt，只有状态查询、设备热插拔、快照与迁移这类管理动作才会再次回到这条路径。

QMP 是 QEMU 对外暴露的 JSON 协议监控接口，libvirt 用它来下发 `cont`、`stop`、`migrate` 等命令并接收事件；在只读诊断时，你也可以用 `virsh qemu-monitor-command` 直接查询一台虚机的运行时状态，而不必依赖 libvirt 的统计缓存。

```bash
$ virsh qemu-monitor-command vm01 --pretty '{"execute":"query-status"}'
{
    "return": {
        "status": "running",
        "singlestep": false,
        "running": true
    }
}

$ virsh qemu-monitor-command vm01 --hmp 'info kvm'
kvm support: enabled
```

`query-status` 返回的 `running` 说明 vCPU 当前处于可执行状态，而 HMP 的 `info kvm` 则确认这台 QEMU 进程确实启用了 KVM 加速；如果你看到的是 `kvm support: disabled`，或者 QEMU 启动参数里没有 `accel=kvm`，那么这台虚机很可能退回到了 TCG 软件模拟，CPU 密集型负载会慢一个数量级以上。

QMP 是面向程序的结构化协议，消息是 JSON，命令有明确参数与返回结构，适合平台自动化；HMP 是面向人的文本命令，像 `info registers`、`info mtree`、`info pci` 这类命令在排查设备布局时很直观，但不适合程序解析；libvirt 主要通过 QMP 管理生命周期与迁移，运维现场可以用 `virsh qemu-monitor-command` 切到 HMP 做只读检查。

控制路径的开销主要集中在几处：XML 解析与校验、QEMU 进程创建与初始化、内存注册与页表准备、设备后端建立、镜像打开与加锁；这些动作里，内存越大、设备越多，准备时间通常越长，所以同一镜像在不同规格虚机上的启动耗时差异，往往来自控制路径而不是 Guest 内的引导过程。

控制路径还有一类容易忽略的开销来自 QMP 的同步往返与锁竞争：libvirt 在启动、暂停、查询设备状态时都需要与 QEMU 的监控连接交互，如果上层平台在短时间内对同一台虚机发起大量查询或批量操作，libvirt 的域对象锁与 QMP 串行化就会让操作响应变慢；这种慢与 Guest 业务无关，却经常被误判成虚机性能问题。

控制路径出问题时，现象通常是「操作慢或操作失败」，而不是「运行中的业务变慢」：批量创建慢、`virsh` 查询卡顿、迁移启动不了、定义 XML 报错，都属于这一类；反过来，数据路径出问题时，虚机本身已经跑起来了，表现是 Guest 内的延迟升高、吞吐下降或者网络抖动。

数据路径从 Guest 取到第一条指令开始：CPU 在 Guest 态执行，内存访问经过两级页表翻译，遇到设备寄存器访问时触发 VM Exit；如果设备是 virtio 设备，Guest 驱动会先把请求写进共享的 virtqueue，再通过通知寄存器告诉宿主机，宿主机侧的后端处理完成后通过中断通知 Guest，整条链路决定了一台虚机的 I/O 性能。

设备路径的差异可以用三种形态来理解：全模拟设备把每一次寄存器访问都退出到 QEMU，由 QEMU 的设备模型逐字节模拟，兼容性最好但退出最多；virtio 设备把批量请求放进共享队列，减少了寄存器访问次数，后端仍可在 QEMU 用户态运行；vhost 与 VFIO 直通则把数据面继续往外推，前者把 virtio 后端放进内核线程，后者把物理设备交给 Guest 直接操作，只在配置与中断上借助 VFIO 与 IOMMU。

以一块 virtio-blk 磁盘的写请求为例，Guest 文件系统的 bio 进入 virtio-blk 驱动后，驱动把 scatter-gather 描述符写入 vring 的 avail 环，再向队列 notify 寄存器写入队列索引；宿主机侧的 KVM 捕获到这个通知，如果注册了 ioeventfd 就直接写入 eventfd 唤醒后端，后端从 vring 取走请求、调用 QEMU 块层或 vhost 后端把数据写到宿主机文件或块设备，写完后把结果放回 used 环并注入中断，Guest 的中断处理程序再完成 bio 的回调。

设备直通的思路更彻底：VFIO 把物理设备的 BAR 空间与中断资源交给 Guest，Guest 驱动直接操作设备寄存器与 DMA，几乎不走 QEMU 设备模型；代价是设备被 Guest 独占、热迁移困难，而且必须依赖 IOMMU 做 DMA 重映射与隔离，虚拟化场景下的网卡直通、GPU 直通都属于这一类。

同样一类 virtio 设备也有代际差异：传统 virtio 使用 I/O 端口完成寄存器访问，现代 virtio 1.0 把设备配置与队列通知放进 PCI 的 MMIO 能力结构，Guest 驱动通过 capability 找到 BAR 偏移；这会影响 VM Exit 的形态与观测命令里看到的退出原因，排查老系统与新发行版时不要把两者的寄存器布局当成同一套。

这里还有一个容易忽略的加速点：KVM 的 `ioeventfd` 与 `irqfd` 机制。Guest 写 virtio 通知寄存器时，KVM 可以把这个 MMIO/PIO 写直接转换成对宿主机 eventfd 的通知并立即恢复 Guest 执行，不必先退出到 QEMU；宿主机的 vhost 后端处理完请求后，又可以通过 `irqfd` 向 KVM 注入虚拟中断，中断再通过虚拟 APIC 投递给 Guest，这两步把「通知」与「中断」从用户态往返中拿了出来，这也是 virtio 加 vhost 组合性能好的重要原因。

把数据路径从 Guest 的 virtio 通知一直画到宿主机后端与中断回注，就能看清哪些步骤会触发 VM Exit，哪些步骤已经被搬进内核或独立后端。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    G["Guest 应用发起 I/O"] --> V["virtio 驱动<br/>写描述符与通知寄存器"]
    V -->|"MMIO / PIO 通知"| K["KVM 捕获通知"]
    K -->|"ioeventfd 命中，写入 eventfd"| H["vhost 内核后端 /<br/>vhost-user 进程 / QEMU I/O 线程"]
    K -->|"未命中，返回用户态"| Q["QEMU 设备模型<br/>模拟寄存器与 DMA"]
    Q --> H
    H --> N["tap / OVS / 块设备文件<br/>或 VFIO 直通设备"]
    N -->|"DMA 完成"| H
    H -->|"irqfd 注入中断"| K
    K -->|"虚拟中断投递给 vCPU"| G
    classDef guest fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef kvm fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef host fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class G,V guest
    class K kvm
    class H,Q,N host
```

如上图所示，一次 Guest I/O 需要经过「通知、出队、后端处理、中断注入」四个阶段，真正昂贵的部分往往不是内存拷贝，而是通知与中断穿过用户态边界带来的 VM Exit；vhost 与 ioeventfd/irqfd 的价值，就是把设备的数据面从 QEMU 主循环里挪到内核或独立线程里，让通知与中断尽量留在内核态完成。

两条路径之间也存在耦合点，最典型的是设备热插拔、在线调整内存或 CPU、气球回收、快照与热迁移：这些动作本身是控制操作，但它们会修改数据路径上的设备表、内存映射或队列状态，因此可能在短时间内引起 Guest 的性能抖动；如果你发现虚机抖动的时间点与某次管理操作吻合，应当先怀疑这种控制面与数据面的耦合，而不是直接判定虚机不稳定。

热迁移把这种耦合展示得最清楚：它一边在控制路径上通过 libvirt 与 QMP 发起迁移任务、协商目标宿主机与迁移参数，一边在数据路径上持续扫描 Guest 内存的脏页、通过迭代拷贝把脏页追平，迁移过程中 Guest 仍在运行。当脏页产生速度超过网络带宽时，迁移就会迟迟无法收敛，所以评估热迁移不能只看管理接口是否成功，还要看脏页速率与带宽这两个数据面指标。

设备热插拔同样横跨两条路径：`virsh attach-device` 或 QMP 的 `device_add` 会先在控制路径上校验设备地址、分配中断与资源，再把新设备注册到 QEMU 设备模型并通知 Guest 重新枚举，这一过程可能引发 Guest 内部的驱动加载与中断抖动。如果把这些抖动归因成宿主机不稳定，很容易开错药方，更合理的做法是把操作时间点与 Guest 日志对上，确认抖动是否由设备枚举引起。

排查时先用一个简单判据把范围切开：受影响的是管理操作还是业务延迟。管理操作慢，就去查 libvirt 日志、QEMU 启动参数、QMP 往返与资源准备；业务延迟高，就去查 vCPU 调度、内存缺页、设备队列与宿主机资源竞争，这个判据能把后续排查范围砍掉一半。

**控制路径决定这台虚拟机能不能被创建和管理，数据路径决定它跑得有多快。**

**判断问题该往哪条路径查，最快的判据是看受影响的是管理操作还是业务延迟。**

## 把调用链放回现场：一次启动失败与一次卡顿的复盘

前面几节把静态的三层分工拆开了，现在把这条调用链放回现场，看两个最常见的场景：一个是 `virsh start` 失败，另一个是虚机运行中偶发卡顿；两件事看着都像「虚机有问题」，但沿着控制路径与数据路径拆开之后，排查的起点完全不同。

先看启动失败。假设你在宿主机上执行 `virsh start vm02` 后拿到类似下面这样的报错，libvirt 已经把失败阶段与大致原因写在了错误文本里，剩下的工作是把这条文本对应回调用链的某一环。

```bash
$ virsh start vm02
error: Failed to start domain 'vm02'
error: internal error: process exited while connecting to monitor: \
2026-12-21T10:02:17.381211Z qemu-system-x86_64: \
Could not access KVM kernel module: Permission denied
failed to initialize KVM: Permission denied
```

看到 `failed to initialize KVM` 这样的错误，排查顺序应当从 libvirt 的声明层往内核层推：先确认 `virsh` 连的是 system 还是 session、`virtqemud` 或 `libvirtd` 进程以哪个用户运行，再检查 `/dev/kvm` 的权限与 `kvm_intel`/`kvm_amd` 模块是否加载，最后确认 SELinux 或 AppArmor 是否拦截了设备访问。

如果错误发生在 monitor 连接之前，问题更可能在 QEMU 进程启动或设备初始化。libvirt 的详细日志位于 `/var/log/libvirt/qemu/vm02.log`，模块化守护进程的日志还会进入 systemd journal，你可以把失败前的最后几十行捞出来，和 `virsh domxml-to-native qemu-argv` 生成的命令行逐项对照。

```bash
$ tail -n 20 /var/log/libvirt/qemu/vm02.log
$ journalctl -u virtqemud -n 50 --no-pager
$ ls -l /dev/kvm
crw-rw----+ 1 root kvm 10, 232 Dec 21 10:00 /dev/kvm
$ lsmod | grep -E '^kvm(_intel|_amd)?\b'
kvm_intel             372736  8
kvm                  1245184  1 kvm_intel
irqbypass              16384  1 kvm
```

上面几条命令分别给出 QEMU 自己的日志、libvirt 守护进程的日志、设备权限与内核模块状态；如果 `/dev/kvm` 不存在，说明 kvm 模块没有加载或者 BIOS 没有打开虚拟化扩展。如果设备存在但 QEMU 仍报错，再看运行 libvirt 的用户是否在 kvm 组里，以及安全模块有没有拒绝开放设备。

启动耗时还可以进一步拆开看：QEMU 日志里从进程启动、设备初始化、QMP 就绪到 Guest 开始输出的时间戳，能把「libvirt 准备阶段」「QEMU 设备初始化阶段」「Guest 引导阶段」分开。如果你只拿 `virsh start` 到 SSH 可连的总时间做优化，很容易把镜像内部的 systemd 引导问题误判成虚拟化平台慢。

排除了控制路径的失败之后，再看一个运行中的案例：某台虚机偶尔卡顿，Guest 内 CPU 使用率并不高，宿主机上的磁盘与网络也没有看到饱和，此时最容易犯的错误是直接给虚机加核。

正确的第一步是判断虚机是在等 CPU、等内存还是等设备。先在宿主机上隔几秒取两次 `virsh domstats vm01 --cpu-total` 的 `cpu.time` 差值，再对照 Guest 内的 `/proc/stat` steal 与 `top` 的 st 列，看看虚机是否一直在消耗 CPU 时间却拿不到足够的执行机会。

如果 vCPU 线程在 `ps -T` 里长期处于 R 状态，同时 `/proc/pressure/cpu` 的 some avg10 持续升高，而宿主机的运行队列里还有其他密集负载，那么卡顿就来自宿主机的 CPU 竞争。这时再去调整绑核、超分比或隔离干扰负载，才对症。

```bash
$ cat /proc/pressure/cpu
some avg10=12.43 avg60=8.17 avg300=4.26 total=18392041
full avg10=0.00 avg60=0.00 avg300=0.00 total=0
```

PSI 的 some 表示至少有一个任务因为等待 CPU 而停顿的时间比例，full 表示所有非空闲任务都被阻塞的时间比例。在上面这个例子里，some avg10 超过 12% 说明最近十秒 CPU 已有明显争抢，但 full 仍然为 0，说明系统还没有被压到完全无法推进的程度，这种中间状态恰好是虚机偶发卡顿最容易出现的区间。

这个案例还可以继续往下验证：如果 Guest 的 vCPU 数量多于宿主机可用物理核，且多个虚机同时运行计算密集型负载，vCPU 线程在运行队列里排队的时间会被计入 Guest 感知到的延迟。把虚机的 vCPU 线程用 `virsh domstats` 与 `ps -T` 对齐，再结合宿主机上的 PSI 与 `perf sched`，就能区分是单台虚机负载过高，还是宿主机整体超分过度。

反过来，如果 Guest 内 CPU 打满、业务却并不慢，先不要急着加核。若 vCPU 线程一直处于运行态且 VM Exit 很少，说明 Guest 在纯计算或者忙等，问题可能在应用自身的自旋锁、轮询线程或多余的工作线程；若 VM Exit 频率很高，则要回到设备路径，看是不是大量小 I/O 把 CPU 时间耗在了退出处理上。

还有一种很典型的分类题：批量创建虚机很慢，而已经运行的虚机业务完全正常。按前面的判据，这属于控制路径问题，排查方向应当是 libvirt 的 RPC 与锁、QEMU 进程创建、镜像打开与存储后端，而不是去查 vCPU 调度或者网络吞吐；先给现象归类，再选路径，往往比同时翻五层日志更有效。

还有一种现场故障是虚机突然变成 shut off 或 crashed：如果 QEMU 进程还在而域状态变成 paused，优先检查磁盘锁与存储连接；如果 QEMU 进程已经退出，去 `/var/log/libvirt/qemu/<domain>.log` 找退出前的最后一条错误，常见原因包括宿主机 OOM Killer 杀掉 QEMU、磁盘 I/O 错误导致 QEMU abort、以及 QMP 连接断开后 libvirt 主动结束进程。这类问题属于控制路径的异常收尾，不要只进 Guest 内查内核日志。

把这三个案例放在一起看，你会发现调用链的价值不在于背出每一步的函数名，而在于知道每一步失败时会在哪里留下证据。设备权限失败会落在 QEMU 日志与 `virsh` 错误文本里，宿主机调度延迟会落在 vCPU 线程状态与 PSI 里，设备通知与中断的开销会落在 KVM 退出事件与设备后端日志里。

## 观测与边界：在宿主机上怎样看清一台虚拟机

讲到观测，宿主机上能用的入口很多，但真正有价值的是先确定「这个问题属于哪一层」，再去选对应的工具；把观测入口按 libvirt 域、QEMU 进程与线程、KVM 内核事件、Guest 内部四层排开，排查时就不会在一堆命令里乱撞。

观测的第一原则是先确定时间范围与对象：同样一条指标，取 1 秒、1 分钟还是 1 小时的窗口，得到结论可能完全相反；同样一个 CPU 数字，属于宿主机、QEMU 进程、某个 vCPU 线程还是 Guest 内部，含义也完全不同。

第一层是 libvirt 视角：`virsh list --all` 看域的列表与状态，`virsh dumpxml` 看期望配置，`virsh domstate --reason` 看状态原因，`virsh domstats` 看聚合统计；这些数据的优点是稳定、统一，适合告警与趋势观测，缺点是粒度偏粗，而且单位与累计口径需要自己换算。

```bash
$ virsh domstats vm01 --state --cpu-total
Domain: 'vm01'
  state.state=1
  state.reason=1
  cpu.time=1082459300000
  cpu.user=879201100000
  cpu.system=203258200000
```

这里的 `state.state=1` 对应 virsh 文档里的 RUNNING 状态，`cpu.time` 是域累计消耗的 CPU 时间，单位是纳秒，单看绝对值意义不大，需要隔一段时间取差再除以间隔，才能得到相当于多少个 CPU 核的占用；如果你直接拿它和 `top` 里看到的瞬时百分比比较，往往会误以为两边数字对不上，其实只是口径不同。

第二层是进程与线程视角：`ps -T` 或 `top -H` 能看到每个 vCPU 线程的 CPU 占用，`perf sched` 或 `/proc/<pid>/task/<tid>/stat` 能进一步看到线程被调度上 CPU 的等待时间；虚机的 CPU 占用是多个线程之和，所以 `top` 里一个 QEMU 进程的 CPU 百分比超过 100% 是正常的，而在虚机内部看到的 CPU 使用率又不包含宿主机调度延迟与退出处理的开销。

第三层是 KVM 与内核视角：`perf stat -e 'kvm:*'` 可以按事件统计 VM Entry、VM Exit 与缺页等虚拟化事件的次数，`perf trace -e kvm:kvm_exit` 可以按退出原因观察一段时间内的退出分布，tracefs 里的 `/sys/kernel/debug/tracing/events/kvm/` 则列出了当前内核支持的全部 KVM tracepoint；如果再加上 `/proc/pressure/cpu` 与 `/proc/interrupts`，你就能把虚机性能和宿主机的 CPU 压力、中断分布对上号。

此外，tracefs 里的 KVM 事件依赖内核开启相关配置与 debugfs 挂载，部分发行版可能默认关闭或限制访问权限；如果 `/sys/kernel/debug/tracing/events/kvm/` 不存在，先检查 debugfs 是否挂载与内核配置，再考虑换用 perf 或 kvm_stat，不要直接认定内核不支持虚拟化事件。

```bash
$ perf stat -e 'kvm:*' -p 18432 sleep 5

 Performance counter stats for process id '18432':

       1,284,390      kvm:kvm_entry
       1,284,372      kvm:kvm_exit
          42,138      kvm:kvm_page_fault
           9,745      kvm:kvm_msr
```

这段输出里最值得看的是 `kvm_exit` 与 `kvm_page_fault` 相对于 Guest 执行时间的比例，退出次数越高说明 Guest 被频繁打断，缺页事件多则提示内存路径有优化空间；需要注意的是，perf 统计本身也有开销，采样时间要短、范围要收敛，在繁忙的生产宿主机上不要把全量追踪当成常规操作。

第四层是 Guest 内部视角：`/proc/stat` 里的 steal 字段、`top` 里的 st 列与 `/proc/pressure/cpu` 可以反映 Guest 认为自己的 vCPU 被宿主机抢走了多少时间，但 steal time 只是 Guest 侧的一个线索，它可能被虚拟时钟精度与内核配置影响，最终还要回到宿主机侧看 vCPU 线程的调度延迟与 PSI；如果 Guest 内 CPU 很满、宿主机侧 vCPU 线程却很闲，问题多半在 Guest 内部的忙等或轮询，而不是宿主机算力不够。

在 OpenStack 这类平台上，你还能从 Nova 与监控系统看到另一套虚机指标，它们往往来自 libvirt 统计再经过聚合与采样，所以与直接在宿主机上看到的数字不同并不奇怪；比较之前先对齐采集周期、是否包含停机时间、CPU 时间是累计值还是区间值、内存是 balloon 口径还是宿主机 RSS 口径，否则很容易把口径差异当成故障。

观测工具本身也要纳入成本：`strace` 跟 QEMU 的 ioctl 会显著放大系统调用开销，`perf record` 的全量采样在繁忙宿主机上可能造成可观的性能扰动，tracefs 里打开 `kvm:kvm_exit` 事件在高退出率负载下会产生大量记录；现场排查应当先看聚合计数，再针对可疑的虚机或时间段做短时追踪。

把观测入口和排查顺序收敛成下面这张图之后，你会发现排查虚机问题和排查普通进程问题没有本质区别，都是先确定症状属于控制路径还是数据路径，再用由外向内、由粗到细的视角逐层缩小范围。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["虚机变慢或管理操作失败"] --> B{"受影响的是管理操作<br/>还是业务延迟"}
    B -->|"创建、查询、迁移等操作慢"| C["控制路径<br/>libvirt 日志与 QMP 往返"]
    B -->|"Guest 内业务延迟升高"| D["数据路径<br/>vCPU、内存与设备队列"]
    D --> E["libvirt 层<br/>virsh domstats"]
    D --> F["进程与线程层<br/>ps -T / top -H / perf sched"]
    D --> G["内核层<br/>perf kvm 事件 / PSI / interrupts"]
    D --> H["Guest 层<br/>/proc/stat steal / top st"]
    C --> I["日志与事件<br/>/var/log/libvirt/qemu/"]
    classDef start fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef ctl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef obs fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class A,B start
    class C,I ctl
    class D,E,F,G,H obs
```

从上图不难看出，控制路径的问题先看 libvirt 与 QMP 的证据，数据路径的问题则要沿着 libvirt 统计、线程调度、内核事件与 Guest 指标四层交叉验证；每一层都要记住自己看到的数字代表谁，不要把进程级 CPU、虚机级 CPU、vCPU 线程 CPU 和 Guest 内 CPU 混在一起比较。

**在宿主机上看到的每一个数字，都有它自己的统计口径和归属层。**

讲到这里，还需要把一些边界和版本差异交代清楚，否则你很容易拿一台机器的经验去套另一台机器。第一，KVM 的 API 版本长期稳定，但能力随内核版本变化，新特性是否可用要通过 `KVM_CHECK_EXTENSION` 查询，较新的 6.x 内核在内存槽、脏页跟踪、机密计算与中断投递上都有新增能力，做工具开发时要按目标内核的能力探测而不是写死假设；第二，libvirt 7.3 之后进入了模块化守护进程的时代，进程名与日志位置和旧版 `libvirtd` 不完全相同，但 XML 语义与 Connection URI 保持兼容。

第三，KVM 的很多机制是架构相关的：x86 有 I/O 端口、VMCS 与 EPT，arm64 没有端口 I/O、使用 MMIO 与不同的 VCPU 初始化接口，设备模型也依赖 virt 机器类型，所以本文的调用链细节默认以 x86_64 的 QEMU/KVM 为参照；第四，嵌套虚拟化默认往往没有打开，即使打开，Guest 里的 VM Exit 也会变成两层退出，性能与迁移能力都会受限，具体约束会在 [[Linux/KVM虚拟化与沙箱/07 Kata、嵌套虚拟化与迁移能力约束|Kata、嵌套虚拟化与迁移能力约束]] 中展开。

宿主机上的资源隔离配置也会直接改变虚机的表现：libvirt 为每个域创建 cgroup、设置 CPU 配额与调度参数，并用 SELinux 或 AppArmor 标签限制 QEMU 能访问的文件与设备。当你用 `virsh` 修改 vCPU 亲和性或内存绑定时，libvirt 会同步更新这些宿主机侧的约束，而绕过 libvirt 直接改 QEMU 进程的亲和性会让配置与实际状态脱节。

KVM 的用户态接口从 2007 年进入主线以来保持了向后兼容，open `/dev/kvm` 后先调用 `KVM_GET_API_VERSION` 得到的值长期是 12，新能力通过 `KVM_CHECK_EXTENSION` 按编号查询。这种「稳定主干加能力位」的设计让 QEMU 可以在新旧内核上运行，但也意味着同一个 QEMU 参数在不同内核上可能走不同的代码路径。

安全边界同样需要单独强调：KVM 与硬件虚拟化提供了 CPU 与内存的隔离，但一台虚机的完整攻击面来自 QEMU 的设备模型、virtio 后端、VFIO 直通、管理接口与镜像内容，任何一个环节的漏洞都可能跨过隔离边界；使用最小的设备集合、及时更新 QEMU 与内核、限制管理接口权限，通常比单纯依赖「开了 KVM 就安全」更可靠。

如果要在安全敏感的场景里使用虚拟化，除了常规的镜像更新与权限收敛，还可以把 QEMU 的设备模型与权限进一步收紧，例如只暴露业务真正需要的设备、用较新的 QEMU 提供的 sandbox 机制限制系统调用、通过 libvirt 的 seclabel 为 QEMU 进程打上 SELinux 或 AppArmor 标签，以及用 VFIO 直通替代高风险的复杂模拟设备。

保密计算是另一条正在变化的边界：AMD SEV、Intel TDX 等能力把 Guest 内存加密并引入私有内存与共享内存的区分，KVM 需要配合 guest_memfd 一类接口管理私有页，QEMU 的设备模型与迁移流程也要适应不能直接读取 Guest 内存的约束；这些能力依赖较新的 CPU、内核与 QEMU，本文的调用链只覆盖常规虚拟化路径，遇到相关环境时要以目标内核的 KVM 能力位和厂商文档为准。

最后把几类常见误判收拢一下：把 KVM 当成整台虚拟机，会把设备与生命周期的问题错判到内核；把 libvirt 当成数据路径组件，会错误地怀疑管理接口拖慢业务；看到 QEMU 进程 CPU 很高就以为虚机算力不够，忽略了线程之和与 Guest 内忙等；只看 Guest 内的 CPU 使用率，不看宿主机调度与 PSI，会把「想跑却跑不到 CPU」误判成「计算不足」；把单次观测当作基线，也会让性能判断失去参照。

理解了这些，你在面对一台虚机变慢或启动失败时，就有了一个稳定的分层模型：先判断是控制路径还是数据路径，再沿着 libvirt、进程线程、内核与 Guest 四层收集证据，最后用对照实验验证结论；接下来我们会把注意力集中到最影响性能的三个变量上，先从 vCPU 在宿主机上如何被调度、超分到底超的是什么讲起，继续阅读 [[Linux/KVM虚拟化与沙箱/02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争|vCPU 调度与超分]] 就能接上这条线。

## 总结

在今天这篇文章中，我为你详细讲解了 KVM、QEMU 与 libvirt 三个角色的职责边界，以及一台虚拟机在宿主机上的完整调用关系。

我们从进程列表里的 QEMU 进程出发，先把 libvirt、QEMU 与 KVM 的分工还原成「描述、模拟、执行」三件事，再沿着 domain XML、QEMU 启动参数与 `/dev/kvm` ioctl 走了一遍控制路径，看到一份声明如何变成进程、内存槽与 vCPU；接着打开 QEMU 的线程视图，拆解了 vCPU 线程的 `KVM_RUN` 循环与 VM Entry/Exit 的成本结构，并把数据路径上的 virtio、vhost、ioeventfd 与 irqfd 放回各自的位置；最后落到 libvirt、进程线程、KVM 内核事件与 Guest 内部四层观测入口，交代了版本、架构、嵌套虚拟化与安全边界上的限制。

如果要用一句话概括这篇的核心判断，那就是：**虚拟化的分工不是组件堆叠，而是把描述、模拟与执行拆到不同的层次，让控制路径保持低频清晰、让数据路径尽量贴近硬件执行。**

理解了这一点，你就能明白为什么同一台虚机在不同设备模型、不同加速配置与不同宿主机负载下会表现得像两台机器，也才能判断一个问题该从 libvirt 的声明、QEMU 的线程，还是 KVM 的退出事件查起。在下一篇文章中，我会顺着 vCPU 线程继续往下讲，看看它在宿主机的运行队列里如何被调度、超分比例是怎样变成 Guest 里的 steal time，以及绑核与隔离究竟解决了什么问题。

## 参考资料

1. Linux Kernel Documentation, *KVM API*: https://docs.kernel.org/virt/kvm/api.html
2. Linux Kernel Documentation, *KVM — Kernel Virtual Machine*: https://docs.kernel.org/virt/kvm/index.html
3. Avi Kivity 等, *KVM: the Linux Virtual Machine Monitor*, Linux Symposium, 2007: https://www.kernel.org/doc/ols/2007/ols2007v1-pages-225-230.pdf
4. QEMU Documentation, *System Emulation*: https://www.qemu.org/docs/master/system/index.html
5. QEMU Wiki, *QMP — QEMU Machine Protocol*: https://wiki.qemu.org/Features/QMP
6. libvirt Documentation, *Domain XML format*: https://libvirt.org/formatdomain.html
7. libvirt Documentation, *Connection URIs*: https://libvirt.org/uri.html
8. Linux Kernel 源码, `virt/kvm/` 与 `arch/x86/kvm/`: https://github.com/torvalds/linux/tree/master/virt/kvm
