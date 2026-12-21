---
title: "03 虚拟化地基——KVM、QEMU 与 libvirt"
date: 2026-12-16
tags: [OpenStack, 虚拟化, Linux, 性能优化, 运维]
keywords: [KVM, QEMU, libvirt, domain XML, os-vif, RBD, qcow2, backing file, QMP, Guest Agent, virtio-scsi]
aliases: [OpenStack虚拟化地基, Nova与libvirt XML, QEMU设备拼装与三层排障]
---

# 03 虚拟化地基——KVM、QEMU 与 libvirt

**摘要：**

搞清控制面三件套如何承接 API 与派发消息后，本文带你下沉到 OpenStack 计算节点，回答一个常被 API 掩盖的核心问题：Nova 自己从来不动手跑虚拟机，那 `nova-compute` 究竟是如何把规格、镜像、云盘与网卡拼装成一台真正运转的 KVM 虚机的。文章开篇先与宿主机内核向的《Linux KVM 虚拟化与性能工程》专栏明确划清边界：那边深挖 CPU 抢占、EPT 页表、内存气球与热迁移脏页收敛的底层机理，本篇则聚焦 OpenStack 控制与执行交界处的设备拼装链路。全文先用三个 `/dev/kvm` `ioctl` 与守护进程结构快速锚定 KVM、QEMU 与 `libvirt` 的三层职责；随后追进 `nova/virt/libvirt/driver.py` 的 `spawn()` 流程，逐段拆解一份包含 `<metadata>`、`hw:*` 拓扑与 UEFI 固件的真实 `domain XML`；接着分别剖析 Glance 本地 `qcow2` 差分链、Cinder RBD 与 iSCSI 多路径 `<disk>` 拼装，以及 Neutron VIF 经 `os-vif` 接出的 OVS 混合网桥、原生直插、DPDK `vhost-user` 与 SR-IOV 接线形态；最后通过 `qemu-system-x86_64` 启动参数、QMP/QGA 后门与三层状态对账案例，帮你建立一套从报障单一路追查到进程和存储后端的排障坐标。

## 先划清边界：OpenStack 侧看虚拟化，和宿主机内核视角有什么不同

今天我和你分享的主题是：OpenStack 计算节点的虚拟化地基，以及 `nova-compute` 如何指挥 `libvirt` 和 QEMU 把一台虚拟机真正拼装并拉起来。

在上一篇文章 [[云原生/OpenStack/02 控制面三件套——MariaDB、RabbitMQ 与 Keystone|02 控制面三件套——MariaDB、RabbitMQ 与 Keystone]] 中，我们一路追到了消息队列把 `compute.<host>` 启动指令投递给计算节点那一刻。

今天这篇文章正好从这里接棒，把 `nova-compute` 收到消息之后在宿主机上做的每一个动作掀开给你看。

不过，在正式进入代码和 XML 之前，我必须先帮你把本篇和知识库里另一个姊妹专栏 [[Linux/KVM虚拟化与性能工程/00 专栏导览|Linux KVM 虚拟化与性能工程]] 的边界彻底划清楚。

两个专栏都会频繁出现 KVM、QEMU、`libvirt`、NUMA 和 `virtio` 这些名词，如果不提前划清分工，你很容易觉得两处都在重复讲同一件事。

| 维度 | 《Linux KVM 虚拟化与性能工程》专栏 | 本篇（OpenStack 虚拟化地基） |
| :--- | :--- | :--- |
| 观察视角 | 宿主机内核与单机运行时性能视角 | OpenStack 平台与 `nova-compute` 编排视角 |
| 核心关注点 | 为什么虚机跑得慢、VM exit 开销、调度与内存机理 | Nova 怎么把 API 参数翻译成 XML 并拉起、管理虚机 |
| CPU 与内存 | vCPU 运行队列、Steal Time、EPT/NPT、大页、Balloon 实验 | `flavor` `hw:*` 元数据怎么映射成 `<cputune>`、`<numatune>` 与 `<cpu>` |
| 存储与网络 | `virtio` 环形队列 `vring`、通知抑制、`vhost` 内核态 IO 路径 | Glance `_base` 差分链、Cinder RBD `<disk>` 与 `os-vif` 网卡拼装 |
| 迁移与排障 | 热迁移脏页速率、收敛判定与跨 Guest/Host 干扰实验 | `virsh dumpxml` 与 `ps` 参数核对、QMP 后门、Nova 与 `libvirt` 对账 |

看明白这张分工表之后，整篇文章的定位就非常清爽了。

假如某一天你想深究「为什么 Intel VT-x 满足了 Popek 与 Goldberg 判据」「为什么 `vring` 批处理能显著降低中断开销」或者「为什么热迁移在 10 Gbps 网卡上迟迟不收敛」，请直接翻阅 [[Linux/KVM虚拟化与性能工程/00 专栏导览|Linux KVM 虚拟化与性能工程]] 里的对应专篇。

而今天我们聚焦的问题只有一个：**Nova 这位「管家」，是怎么靠 `libvirt` 这份标准合同，驱动 QEMU 和 KVM 这两位「工人」把云平台里的规格、镜像、云盘与多租户网卡落成真实进程的。**

打个通俗的比方：计算节点就像一家标准化的酒店。

Nova 是前台与运营总部，只负责接单、核对房型、记账发工单，从不自己进房间铺床。

`libvirt` 是客房领班，把总部发来的「302 房要大床、加行军床、拉独立宽带」翻译成一份严谨的标准工单（`domain XML`）。

QEMU 是真正进房间搬设备、模拟磁盘和网卡的服务团队，而内核里的 KVM 模块就是大楼的承重结构和水电管网。

从技术演进上用两句话快速垫个底：x86 架构早年因为部分敏感指令在非特权态执行时不会陷入，长期靠 VMware 的二进制翻译或 Xen 的半虚拟化绕道；直到 2005 至 2006 年 Intel VT-x 与 AMD-V 硬件辅助虚拟化成熟后，Avi Kivity 团队在 2007 年将 KVM 合入 Linux 2.6.20，直接把 Linux 内核本身变成了 Hypervisor。

从此以后，每一台虚拟机就是一个普通的 Linux 进程，每一个 vCPU 就是进程里的一个可调度线程，客户机内存就是进程虚拟地址空间里的一块映射。

下面这三行极简的 C 语言伪代码，就是 QEMU 通过 `/dev/kvm` 字符设备与内核 KVM 模块打交道的全部骨架：

```c
// QEMU 打开 /dev/kvm 后通过三个核心 ioctl 把 CPU 与内存虚拟化交给 Linux 内核
int vm_fd   = ioctl(kvm_fd, KVM_CREATE_VM, 0);    // 1. 创建一个虚拟机上下文
int vcpu_fd = ioctl(vm_fd,  KVM_CREATE_VCPU, 0);  // 2. 为该虚拟机创建可被内核调度的 vCPU 线程
ioctl(vcpu_fd, KVM_RUN, 0);                       // 3. 切入非根模式跑客户机代码；遇设备 IO 则退回用户态 QEMU 处理
```

读懂这三行，你就抓住了 KVM 与 QEMU 的职责切分：KVM 只负责 CPU 和内存这两块最贴近硬件的虚拟化，而客户机看到的磁盘控制器、网卡、中断控制器、串口、VNC 显卡全由用户态的 QEMU 进程负责模拟。

早期发行版为了方便维护曾分叉出 `qemu-kvm`，但 2012 年 QEMU 1.3 起就已经重新合流，如今你在计算节点上看到的 `qemu-system-x86_64` 与 `/usr/libexec/qemu-kvm` 本质上是同一份代码的不同打包。

不过，OpenStack 并没有让 `nova-compute` 直接去拼装动辄几千字节的 QEMU 命令行参数，也没有让它直接去调 `/dev/kvm`，而是特意在中间隔了一层 `libvirt`。

**`libvirt` 在虚拟化世界里扮演的角色就像数据库领域的 ODBC/JDBC：它向上给 `nova-compute` 暴露稳定的 Python/C API 与声明式 XML Schema，向下屏蔽 QEMU 不同版本以及 Xen、LXC 等异构引擎的参数差异。**

这里需要特别补一个现代部署里常见的守护进程演进细节。

传统的 `libvirt` 是一个包揽一切的单体进程 `libvirtd`，但在近几年的 RHEL 9、Ubuntu 22.04/24.04 以及新版 Kolla 部署里，官方已经逐步把它拆分成一组模块化守护进程：专管 QEMU 虚机的 `virtqemud`、专管存储池的 `virtstoraged`、专管虚拟网络的 `virtnetworkd`、专管硬件设备的 `virtnodedevd`，以及一个极为实用的日志代理进程 `virtlogd`。

模块化之后，某个外围子模块崩溃或重启不会轻易牵连正在跑的虚机管理；而 `virtlogd` 负责接管 QEMU 控制台和串口日志的文件描述符与滚动切割，避免了过去客户机疯狂刷屏输出时把日志写爆甚至拖死主守护进程的风险。

排查现场时记得先看清 `systemctl` 里跑的是 `libvirtd` 还是 `virtqemud`（更多底层调用链对比可参见 [[Linux/KVM虚拟化与性能工程/01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系|一台虚拟机如何运行]]）。

同时别忘了，`nova-compute` 启动时还会先通过 `virsh nodeinfo` 和 `virsh capabilities` 探查宿主机到底有多少物理核、多少内存、分几个 NUMA 节点、支持哪些 CPU 指令集特性，再把这份能力账上报给 Placement，这也是调度器后续能算准「哪台机器装得下这台虚机」的原始依据。

我把计算节点上从 `nova-compute` 到 KVM 内核模块的控制与数据路径画在了下面这张分层图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    NC["nova-compute<br/>（libvirt driver / spawn）"] -->|"libvirt-python 绑定<br/>defineXML / createWithFlags"| LIB["libvirt（libvirtd 或 virtqemud）<br/>校验 XML、管理 cgroup 与套接字"]
    OSV["os-vif 插件<br/>（vif_plug_ovs / linux_bridge）"] -.->|"预先创建 tap / qbr / OVS 端口"| NET["宿主机网络栈（OVS / OVN / Bridge）"]
    NC -->|"调用 plug()"| OSV
    LIB -->|"execve 启动进程并传参"| QEMU["qemu-system-x86_64 进程<br/>（模拟磁盘/网卡/串口/VNC + QMP）"]
    QEMU <-->|"ioctl: KVM_RUN"| KVM["Linux 内核 KVM 模块<br/>（VT-x / AMD-V 与 EPT）"]
    QEMU <-->|"librbd / libaio / qcow2"| STO["本地盘 _base 或 Ceph RBD"]
    QEMU <-->|"vhost-net / tap fd"| NET

    classDef ctrl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef data fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class NC,OSV ctrl
    class LIB mid
    class QEMU,KVM,STO,NET data
```

图 1 计算节点上 nova-compute 经 libvirt 与 os-vif 驱动 QEMU/KVM 的控制与数据分层

如上图所示，整台计算节点清晰地切成了「控制编排」「抽象翻译」和「执行数据面」三层。

哪怕控制面的 MariaDB、RabbitMQ 和 Nova 全部瘫痪，甚至 `libvirtd`/`virtqemud` 自己重启了一下，图中最下方那行正在运转的 QEMU 进程、KVM 内核态执行、Ceph RBD 和 OVS 依然不会停摆，虚机里的业务流量照常飞驰。

## Nova 是怎么把 API 对象翻译成 domain XML 的

理清三层分工后，我们把镜头拉近到 `nova-compute` 源码内部，看一看它收到一条创建虚机的 RabbitMQ 消息后，究竟经历了哪几个步骤才吐出那份著名的 `domain XML`。

在 Nova 源码树里，核心入口位于 `nova/virt/libvirt/driver.py` 中的 `LibvirtDriver.spawn()` 方法，而每个 XML 节点对应的 Python 数据模型则封装在 `nova/virt/libvirt/config.py` 里（例如 `LibvirtConfigGuest`、`LibvirtConfigGuestDisk`、`LibvirtConfigGuestInterface`）。

整个拼装过程并不是拿一段死板的字符串模板做正则替换，而是由驱动层一步步向周边服务收集「原料」，组装成强类型的 Python 对象后再序列化为 XML 交给 `libvirt`。

```python
# nova/virt/libvirt/driver.py 简化伪代码：spawn() 主干拼装流程
def spawn(self, context, instance, image_meta, injected_files,
          admin_password, allocations, network_info=None, block_device_info=None):
    disk_info = blockinfo.get_disk_info(CONF.libvirt.virt_type, instance, image_meta, block_device_info)
    # 1. 准备本地盘派生镜像或验证 config drive，跳过 RBD 卷启动场景
    self._create_image(context, instance, disk_info, image_meta, block_device_info)
    # 2. 生成完整的 LibvirtConfigGuest XML 字符串（含 CPU/NUMA/metadata/disk/interface）
    xml = self._get_guest_xml(context, instance, network_info, disk_info, image_meta, block_device_info)
    # 3. 提前把宿主机侧 tap/qbr/OVS 网卡插好并启动虚机
    self._create_guest_with_network(context, xml, instance, network_info, block_device_info)
```

读完这段骨架伪代码，你可以看到 `_get_guest_xml()` 才是把 OpenStack 业务抽象翻译成虚拟化语言的真正翻译官，而且 `_create_guest_with_network()` 严格保证了先插网卡再拉进程的先后顺序。

如果把这一过程连同跨服务调用画成时序图，就是下面图 2 的样子。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    autonumber
    participant NC as "nova-compute (spawn)"
    participant GL as "Glance"
    participant CI as "Cinder"
    participant NE as "Neutron / os-vif"
    participant CFG as "LibvirtConfigGuest"
    participant LV as "libvirt (virtqemud)"

    NC->>GL: "1. _create_image() 下载镜像至 _base 并派生差分盘"
    NC->>CI: "2. 获取 Cinder BDM connection_info（若从卷启动或挂卷）"
    NC->>CFG: "3. _get_guest_xml() 写入 CPU/内存/NUMA/metadata"
    CFG-->>NC: "生成含 <disk> 与 <interface> 的完整 XML 字符串"
    NC->>NE: "4. plug_vifs() 创建宿主机侧 tap/qbr/OVS 端口"
    NC->>LV: "5. _create_guest() 调用 defineXML() 与 createWithFlags()"
    LV->>LV: "校验 Schema、配置 cgroup 与安全标签（AppArmor/SELinux）"
    LV-->>NC: "6. 返回运行中的 Domain 句柄，QEMU 进程已拉起"
```

图 2 nova-compute spawn() 收集跨服务素材并生成 domain XML 的调用时序

从上图中不难看出一个极其关键的时序约束：Nova 必须先调用 `plug_vifs()` 把宿主机上的 `tap` 网卡、安全组网桥和 OVS 端口准备好，再通知 `libvirt` 启动 QEMU 进程，否则 QEMU 打开虚拟网卡句柄时会立刻报错退出。

而在真正调 `defineXML()` 之前，Nova 还会先把这份配置写进 `/var/lib/nova/instances/<uuid>/libvirt.xml` 留档，随后由 `libvirt` 接手持久化到 `/etc/libvirt/qemu/instance-xxxxxxxx.xml`。

另外别小看 `nova.conf` 里的 `[libvirt]` 配置段，它就像一份总开关清单，直接决定生成的 XML 长什么样：

```ini
# /etc/nova/nova.conf 片段：直接影响 domain XML 与 QEMU 参数的核心开关
[libvirt]
virt_type = kvm
cpu_mode = custom
cpu_models = Cascadelake-Server
images_type = qcow2
hw_disk_discard = unmap
live_migration_tunnelled = false
```

上面每一行都会原原本本地反映在最终生成的 XML 里。比如只要你把 `virt_type` 错配成 `qemu`，或者计算节点 BIOS 没开 VT-x 被运维临时改成了 `qemu`，整台宿主机上的虚机就会悄无声息地退化成纯软件模拟。

接下来，我们直接打开一台真实感极强的 OpenStack 虚拟机，用 `virsh dumpxml instance-00000042` 看看 Nova 到底交出了一份什么样的「标准工单」：

```xml
<domain type='kvm'>                                  <!-- kvm=硬件加速；若见 qemu 则是纯软件模拟，性能暴跌 -->
  <name>instance-00000042</name>                     <!-- Nova 内部域编号，并非用户看到的虚机名 -->
  <uuid>0f4d8e2c-9a1b-4c3d-8e5f-1234567890ab</uuid>  <!-- 与 Nova DB instances.uuid 一一对应 -->
  <metadata>                                         <!-- 溯源指纹：清理孤儿域时用来反查归属项目与规格 -->
    <nova:instance xmlns:nova="http://openstack.org/xmlns/libvirt/nova/1.1">
      <nova:flavor name="4c8g-dedicated">
        <nova:memory>8192</nova:memory><nova:vcpus>4</nova:vcpus>
      </nova:flavor>
      <nova:owner><nova:user uuid="u1">ops</nova:user><nova:project uuid="p1">prod</nova:project></nova:owner>
    </nova:instance>
  </metadata>
  <memory unit='KiB'>8388608</memory>                <!-- 来自 flavor.ram_mb（8192 MiB） -->
  <memoryBacking><hugepages><page size='2048' unit='KiB'/></hugepages></memoryBacking>
  <vcpu placement='static'>4</vcpu>                  <!-- 来自 flavor.vcpus -->
  <cputune>                                          <!-- 来自 hw:cpu_policy=dedicated 与 thread_policy -->
    <vcpupin vcpu='0' cpuset='8'/>
    <vcpupin vcpu='1' cpuset='9'/>
    <emulatorpin cpuset='0-1'/>                      <!-- QEMU 辅助线程单独绑核，避开业务 vCPU -->
  </cputune>
  <numatune><memory mode='strict' nodeset='0'/></numatune> <!-- 来自 hw:numa_nodes=1，内存严格绑定 Node 0 -->
  <os>
    <type arch='x86_64' machine='pc-q35-6.2'>hvm</type>
    <loader readonly='yes' type='pflash'>/usr/share/OVMF/OVMF_CODE.fd</loader>
    <nvram>/var/lib/libvirt/qemu/nvram/instance-00000042_VARS.fd</nvram>
  </os>
  <features><acpi/><apic/></features>
  <clock offset='utc'><timer name='kvmclock' present='yes'/></clock>
  <cpu mode='host-passthrough' check='none'/>        <!-- 直接把宿主机 CPU 指令集特性映射进客户机 -->
  <devices>
    <emulator>/usr/bin/qemu-system-x86_64</emulator>
    <!-- 此处挂载 <disk> 与 <interface>，见后两节展开 -->
    <graphics type='vnc' port='5900' autoport='yes' listen='10.10.0.12'/>
    <console type='pty'/>                            <!-- virsh console 串口重定向入口 -->
    <channel type='unix'>                            <!-- QEMU Guest Agent 通信管道 -->
      <target type='virtio' name='org.qemu.guest_agent.0'/>
    </channel>
  </devices>
</domain>
```

这份 XML 就是 OpenStack 里 `flavor`、`extra_specs`、镜像属性和 `nova.conf` 所有参数最终落地的「唯一诚实账本」。

当你怀疑自己在 `flavor` 里配了绑核、大页或者 NUMA 亲和却好像没生效时，不要只盯着 Nova API 的返回结果，直接登宿主机敲 `virsh dumpxml`，真相白纸黑字写在标签里。

逐段挑五个最容易踩坑的地方重点解读一下。

第一处是 `<domain type='kvm'>`：如果排障时猛然发现这一行写成了 `type='qemu'`，说明 KVM 硬件加速根本没有生效（常见于 BIOS 没开 VT-x、嵌套虚拟化没打开或 `/dev/kvm` 权限异常），此时虚机退化成了纯软件动态翻译（TCG），性能直接跌掉一个数量级，其他调优全都白费。

第二处是 `<metadata>` 标签：Nova 会在这里刻进实例对应的项目 UUID、用户、规格名以及镜像 ID。

将来你在清理孤儿资源时，如果碰到一台叫 `instance-00000099` 却不知道归属哪条业务线的虚机，先读 `<metadata>` 就能立刻把它对回 OpenStack 的租户账本。

第三处是 `<cputune>`、`<numatune>` 和 `<memoryBacking>`：这三个块正是 OpenStack `flavor extra_specs`（比如 `hw:cpu_policy=dedicated`、`hw:cpu_thread_policy=isolate`、`hw:numa_nodes=1`、`hw:mem_page_size=large`）和调度器算账后的物化结果。

至于为什么要把 `vCPU` 和内存钉在同一个 NUMA 节点、为什么要关闭宿主机 THP（透明大页）改用显式 2 MB 大页池、以及 SMT 兄弟核为什么会互相拖累，这些宿主机内核层面的性能账已经在 [[Linux/KVM虚拟化与性能工程/02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争|vCPU 调度与超分]] 和 [[Linux/KVM虚拟化与性能工程/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]] 里拆透了，这里不再重复。

不过在 OpenStack 这侧，你必须看清 `nova-compute` 究竟是怎样把 `flavor extra_specs` 里的几行键值对翻译成 `<cputune>`、`<numatune>` 和 `<memoryBacking>` 三组严丝合缝的 XML 约束的。在底层源码里，`nova/virt/hardware.py` 先根据计算节点 `cpu_dedicated_set`、`cpu_shared_set` 与大页池余量算出拓扑解，随后交给 `LibvirtDriver` 生成三层锁定标签。

第一层是 `<cpu><numa><cell id='0' cpus='0-3' memory='8388608' unit='KiB'/></numa></cpu>` 虚拟 NUMA 声明，它向客户机操作系统如实呈现多片拓扑边界，让客户机内核的调度器和内存分配器自己就能把相关线程与内存页放在同一虚拟片内。紧接着第二层是 `<numatune>` 里的 `<memory mode='strict' nodeset='0'/>` 搭配 `<memnode cellid='0' mode='strict' nodeset='0'/>`，它负责把虚拟 NUMA 节点 0 的全部物理页死死锁在宿主机物理 Node 0 上，一旦该节点内存耗尽，`strict` 模式宁可触发失败也不会偷偷跨 QPI 或 UPI 总线去借远端节点的内存，避免悄无声息引入约 20% 到 30% 的跨片延迟抖动。

第三层则是 `<memoryBacking><hugepages><page size='2048' unit='KiB' nodeset='0'/></hugepages></memoryBacking>` 大页绑定，它告诉 QEMU 改从宿主机启动阶段通过内核参数预留的 `hugetlbfs` 大页池（常见 `2048 KiB` 或 `1048576 KiB`）分配连续物理内存，并可配合 `access mode='shared'` 允许 DPDK `vhost-user` 或 `virtiofs` 等外部用户态进程通过内存映射共享客户机内存。如果在启用了大页的混部节点上没有准确配置 `nova.conf` 中的 `reserved_huge_pages` 给宿主机 DPDK 等系统组件留足余量，或者宿主机内核误开了透明大页（THP）的 `always` 模式导致内核后台反复做内存碎片规整，虚机哪怕绑满了物理核也会遭遇突发的毫秒级毛刺停顿。

再来看 `<cputune>` 内部最容易配错的两组绑核标签：`<vcpupin>` 把每个业务 `vcpu` 线程一一对应地钉死在 `cpu_dedicated_set` 分配出来的独占物理核上（如果 `flavor` 启用了 `hw:cpu_thread_policy=isolate`，调度器还会特意空置同一物理核上的超线程兄弟核，彻底隔绝缓存争抢与微架构侧信道噪声）；而 `<emulatorpin cpuset='0-1'/>` 则是刻意把 QEMU 自身的主事件循环、定时器、串口及 VNC 线程圈进宿主机共享核集合 `cpu_shared_set` 里，防止这些管理杂务抢占业务 `vCPU` 的独占核。同样地，一旦启用了独立磁盘 `iothread`，Nova 还会通过 `<iothreadpin>` 将磁盘 IO 线程一并隔离到共享或指定核上；排查高性能虚机偶发抖动时，第一步就是打开 `virsh dumpxml` 核对 `<emulatorpin>` 和 `<iothreadpin>` 有没有误和业务 `<vcpupin>` 重叠，同时确认宿主机 `reserved_host_memory_mb` 与 `cpu_shared_set` 没有被误挤占，确保控制杂务和业务算力在物理核层面彻底分家。

当开启了 NUMA 与大页绑定的虚机在计算节点启动报错，或者调度器反复报资源足够却落不了地时，排查路径同样可以直接从 XML 下沉到宿主机内核接口。你可以先在对应节点上读取 `/sys/devices/system/node/node0/hugepages/hugepages-2048kB/free_hugepages` 与 `nr_hugepages`（`1G` 大页对应 `hugepages-1048576kB` 目录），核对每个物理 NUMA 片上真实剩下的大页数量是否够装下这台虚机；如果整机剩余页数充足但单一片不足，或者 QEMU 日志直接吐出 `unable to map backing store for guest RAM: Cannot allocate memory`，问题就出在 `nodeset` 严格绑定撞上了单 NUMA 大页碎片或 `reserved_huge_pages` 预留扣除。

至于运行态核对，光看静态 XML 还不够踏实，直接执行 `virsh vcpuinfo`、`virsh emulatorpin` 和 `virsh numatune` 就能把内核此刻真正生效的 CPU 亲和掩码和内存绑定策略打印出来。若发现某个 `vCPU` 线程的亲和列表里混进了远端 NUMA 的物理核，或者 `qemu-system-x86_64` 主进程被 `systemd` 切片的默认规则限制在错误核心集合里，往往意味着宿主机侧其他调度管理脚本覆写了 `libvirt` 原本设定的 `cpuset` 约束，对齐这两端视图比盲目调整 `flavor` 有效得多。

第四处是 `<cpu mode='...'>`，它直接决定着这台虚机未来能不能顺利跨代热迁移。

`host-passthrough` 会把宿主机真实 CPU 型号与所有指令集原样暴露给虚机，性能最好、新指令全能用，但一旦你要把虚机热迁移到一台 CPU 更老的宿主机上就极易报错失败。

`host-model` 会挑一个尽量接近宿主机的命名 CPU 模型加特性旗标，兼容性略好；`custom`（配合上面 `nova.conf` 示例里的 `cpu_models = Cascadelake-Server`）则强制指定一个跨集群最老一代共有的基线模型，牺牲少量新指令换取全集群自由热迁移。

关于 CPU 兼容性与热迁移脏页收敛的边界，你可以延伸阅读 [[Linux/KVM虚拟化与性能工程/05 热迁移性能——脏页速率、收敛、CPU 兼容性与中断时间|热迁移性能]]。

把这三种 `<cpu mode='...'>` 模式背后的拼装机理再往深处拆一层，核心其实全在 `nova-compute` 读取 `nova.conf` 里的 `cpu_mode`、`cpu_models` 与 `cpu_model_extra_flags`，再结合 `libvirt` 经 `virsh capabilities` 探查到的宿主特征集，决定向客户机暴露哪些 `CPUID` 指令位。选错模式的代价平时完全看不出来，只有等到某天宿主机报故障告警、你急着批量热迁移腾空节点时，才会当场撞墙。

先看 `host-passthrough`：它直接翻译成 QEMU 的 `-cpu host`，把宿主机真实的 CPU 型号、缓存拓扑和几乎全部指令集标志（包括 `AVX-512`、`AES-NI` 甚至嵌套虚拟化所需的 `vmx`/`svm`）原样透传给客户机。这种模式在 XML 里通常带有 `check='none'`，性能损耗最低且无需手动维护模型清单，但前提是源宿主机与目标宿主机必须处于几乎一致的 CPU 代际与微码级别，只要目标机少一个已暴露特性位，迁移就会被直接拒绝，而强行绕过检查甚至会在客户机执行到新指令时瞬间触发 `SIGILL` 崩溃。

需要特别留意微码补丁带来的隐形坑：哪怕两台物理机买的是同一款 Intel Xeon 型号，只要其中一台升级过 BIOS 微码打上了侧信道漏洞缓解补丁、另一台还没升，它们在 `SPEC_CTRL`、`SSBD` 或 `MD_CLEAR` 等安全特性位上就会出现差异，此时 `host-passthrough` 下的虚机照样可能在迁移预检里报错失败。因此开启 `host-passthrough` 的节点池，通常还需依赖 `migratable=on` 剔除像 `invtsc`（不可迁移不变时间戳计数器）这类明确禁止迁移的特性。

再看 `host-model`：它的设计意图是折中，在虚机首次启动时由 `libvirt` 自动挑选一个最贴近当前宿主机的命名基线模型，再把宿主机比该模型多出来的标志逐条写成 `<feature policy='require' name='...'/>`，把缺少的写成 `disable`。虽然它在 XML 里比 `host-passthrough` 更容易审计具体暴露了哪些特性，但一定要看清它的单向迁移特性：由于这份展开后的 `<cpu>` 会在启动时冻结进运行态定义，而且仍自动要求了源机全部额外特性，所以从老代宿主机起步的虚机能顺畅迁往新代宿主机，反过来从新代宿主机起步的虚机依然迁不回老代节点。

真正为异构集群跨代热迁移准备的方案，是 `custom` 模式配合 `cpu_models` 与 `cpu_model_extra_flags`。运维团队可以把一个可用区里最老一代服务器和最新一代服务器的指令集交集定为统一基线（例如在 `cpu_models` 中按优先顺序填入 `Cascadelake-Server`、`Skylake-Server` 或 `Broadwell-noTSX-IBRS`），再用 `cpu_model_extra_flags` 显式打开 `pcid`、`spec-ctrl`、`md-clear` 等性能或安全补丁位、同时关掉容易在微码升级中扯后腿的 `hle`/`rtm` 事务内存扩展，牺牲少量新代专属指令换取整座可用区任意两台节点之间的双向自由热迁移。

决定 CPU 模式选型的本质，是在「榨干最新硬件指令集红利」与「保留异构机房跨代双向热迁移能力」之间划出明确的聚合组边界。所以成熟集群很少一刀切，而是让通用计算节点池锁死 `custom` 公共基线，只把 `host-passthrough` 放进独立同代际的 `Host Aggregate` 高性能池或嵌套虚拟化池里；而且在修改 `nova.conf` 调整模型后务必牢记，重启 `nova-compute` 只影响新创建的虚机，存量运行态虚机必须经过冷迁移、硬重启重建 XML 或提前用 `virsh cpu-compare` 与 `virsh domcapabilities` 交叉核验兼容性，才能真正切到新基线上。

在日常机房扩容或批量更换老旧服务器之前，验证 CPU 兼容性其实不需要等到真的触发线上故障迁移才碰运气。标准动作是在新老两代宿主机上先用 `virsh domcapabilities` 导出各自 Hypervisor 支持的基线模型和可用特性清单，再抽取运行中虚机 `virsh dumpxml` 里的 `<cpu>` 片段放到目标机上跑一遍 `virsh cpu-compare`（必要时结合 `--error` 参数直接看缺失哪一个特性标志），只要返回值明确报告兼容并配合测试虚机完成一次「老机迁新机、再从新机回迁老机」的双向演练，才能确认这套 `custom` 基线模型在升级微码后依然站得住脚。

顺带提一个容易被忽视的 `virsh dumpxml --update-cpu` 观测技巧：对采用 `host-model` 的虚机，普通 `dumpxml` 有时只反映当前生效的配置快照，而加上该参数或直接查看迁移时的目标机运行态定义，能让你看清 `libvirt` 到底悄悄给这台虚机补上了哪些 `require` 指令位。一旦发现某台老虚机夹带了目标集群已经弃用的标志（如部分厂商微码调整后消失的 TSX 扩展），就必须在计划维护窗口里完成基线收敛，而不是留着这颗定时炸弹等到宿主机紧急疏散时再爆。

第五处是 `<os>` 里的芯片组与固件组合。

老派的 `pc-i440fx` 兼容面广，但 PCIe 槽位和热插拔能力有限；现代集群普遍转向 `pc-q35`（通过镜像属性 `hw_machine_type=q35` 指定），配合 `<loader>` 和 `<nvram>` 启用 UEFI（OVMF，通过 `hw_firmware_type=uefi` 指定），从而支持 GPU 直通、更多 `virtio` 设备槽位以及安全启动（Secure Boot）。

需要顺手记一个运维细节：一旦虚机启用了 UEFI 并生成了 `<nvram>` 文件，将来手工清理残留域执行 `virsh undefine` 时如果忘了加 `--nvram`（或 `--keep-nvram`），`libvirt` 会直接报错拒绝删除。

还有一处时钟小细节值得留意：Linux 客户机通常配 `kvmclock`（即 `<clock offset='utc'>`），而跑 Windows 虚机时 Nova 还会额外注入 `hyperv` 定时器优化（如 `hv-relaxed`、`hv-vapic`、`hv-spinlocks`）来避免 Windows 在虚拟化环境下的时钟漂移和自旋锁性能暴跌。

> [!warning] 生产避坑：分清四份 XML，绝不把 `virsh edit` 当成永久修改
> 计算节点上同时存在四份视图：`virsh dumpxml` 是当前生效的运行态定义，`virsh dumpxml --inactive` 是下一次重启生效的持久化定义，`/etc/libvirt/qemu/instance-*.xml` 是 `libvirt` 落地的配置文件，而 `/var/lib/nova/instances/<uuid>/libvirt.xml` 是 Nova 的生成留档。哪怕你在宿主机上手工用 `virsh edit` 改好了某块盘的缓存模式，Nova 数据库里对此一无所知；下次有人在控制台执行硬重启（hard reboot）或迁移重建时，`nova-compute` 会毫不留情地按数据库记录重新渲染 XML 覆盖你的手改。临时止血验证可以，永久变更必须改 `flavor` 元数据、镜像属性或 `nova.conf`。

## 存储设备拼装：从 Glance 缓存、qcow2 链到 Cinder RBD XML

看完了计算、内存与固件骨架，接下来我们钻进 `<devices>` 标签里面最影响业务 IO 命运的两个模块：磁盘（`<disk>`）和网卡（`<interface>`）。

在 OpenStack 计算节点上，一台虚拟机挂载的 `<disk>` 根据来源不同，主要分成两条截然不同的拼装路线：一条是**基于计算节点本地磁盘的 Glance 镜像派生路径**，另一条是**绕开本地盘、直接连往 Ceph 或 iSCSI 等远端存储的 Cinder 块存储直挂路径**。

我把这两条存储拼装路径画在了图 3 里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph L1["路线 A：本地盘（Glance 缓存 + qcow2 写时复制）"]
        GL["Glance 镜像服务"] -->|"首次拉取并转 raw/qcow2"| BASE["只读底稿缓存<br/>/var/lib/nova/instances/_base/<hash>"]
        BASE -->|"backing file 引用"| DIFF["实例差分根盘<br/>/instances/<uuid>/disk"]
        DIFF --> DXML1["XML: <disk type='file'><br/>driver qcow2 / cache='writeback'"]
    end

    subgraph L2["路线 B：Cinder RBD 网络直挂（无本地镜像文件）"]
        CIN["Cinder Volume API<br/>返回 connection_info"] --> SECRET["libvirt secret UUID<br/>（保存 Ceph keyring）"]
        SECRET --> DXML2["XML: <disk type='network'><br/>protocol='rbd' / cache='none'"]
        DXML2 -->|"librbd 直连 OSD"| CEPH["Ceph RBD 存储池<br/>volumes/volume-<id>"]
    end

    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef xml fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class GL,CIN,CEPH store
    class BASE,DIFF,SECRET mid
    class DXML1,DXML2 xml
```

图 3 Nova 存储设备拼装的双路径：本地 qcow2 差分链与 Cinder RBD 网络直挂

先看路线 A（本地盘）。

当你在一台没有配置共享 RBD 后端的计算节点上基于某张 Ubuntu 或 Rocky Linux 镜像创建第一台虚机时，`nova-compute` 会先从 Glance 把镜像下载到 `/var/lib/nova/instances/_base/` 目录，以镜像 ID 的 SHA-1 哈希值作为文件名保存一份只读底稿。

紧接着它并不会傻傻地给每台虚机完整复制一份几十 GB 的系统盘文件，而是利用 `qemu-img` 创建一个仅几 MB 大小、通过 `backing file` 指向那份 `_base` 底稿的 `qcow2` 差分文件。

这样一来，同一台宿主机上哪怕同时起五十台相同系统的虚机，系统盘底稿也只占一份磁盘空间。

进到 `/var/lib/nova/instances/<uuid>/` 目录里，你通常能看到这一小族文件：`disk` 是根盘差分文件，`disk.local` 是 `flavor` 定义的临时盘，`disk.swap` 是交换盘，`disk.config` 则是以 `iso9660` 或 `vfat` 只读格式挂载进来的 `config drive` 镜像（在网络和 Metadata 服务还没就绪之前，先把 cloud-init 用户脚本、主机名和 SSH 公钥塞进虚机）。

在终端里用 `qemu-img info` 一眼就能看穿这条镜像链的血缘关系：

```bash
$ qemu-img info /var/lib/nova/instances/0f4d8e2c-9a1b-4c3d-8e5f-1234567890ab/disk
image: /var/lib/nova/instances/0f4d8e2c-9a1b-4c3d-8e5f-1234567890ab/disk
file format: qcow2
virtual size: 40 GiB (42949672960 bytes)
disk size: 1.42 GiB
cluster_size: 65536
backing file: /var/lib/nova/instances/_base/3a8f1c9e44b2d0917e6a5c2b...
```

这里有两处细节在日常运维里非常要命。

第一，绝不能图省磁盘空间手动去删 `_base/` 目录下正在被引用的底稿文件——要靠 `nova.conf` 里的 `remove_unused_base_images = true` 让 Nova 定期核对引用后再清理，一旦误删父镜像，挂在它下面的所有子虚机磁盘会瞬间全家报废。

第二，如果不断基于虚机做快照套快照导致 `backing file` 链越拉越长，每次随机读都要回溯多层元数据索引，读放大和延迟抖动会急剧恶化，必须定期用 `qemu-img convert -O qcow2 disk disk.flat` 把长链压平成独立镜像，或用 `qemu-img rebase -b new_base disk` 合并相邻层。

再看大规模生产环境里更加主流的路线 B：Cinder 块存储直挂。

在「从卷启动（Boot from Volume）」或挂载数据盘时，`nova-compute` 会先调用 Cinder API 的 `attachment_create` / `attachment_update` 握手，拿到一份描述存储协议和寻址信息的 `connection_info` 字典，再交给 `os-brick` 库与 Nova 内部的 `LibvirtVolumeDriver` 去拼出对应的 XML。

注意，不同的存储后端拼出来的 `<disk>` 类型完全不同：如果是传统 iSCSI 或 FC 阵列，`os-brick` 会先在宿主机上调用 `iscsiadm` 登录目标并聚合多路径设备（生成 `/dev/mapper/mpathX`），再交给 `libvirt` 生成 `<disk type='block'><source dev='/dev/mapper/mpathX'/></disk>`；而如果是 Ceph RBD，甚至不需要在宿主机内核里挂载块设备，直接由 QEMU 内置的 `librbd` 驱动通过网络直连 OSD，生成的 `<disk>` XML 长下面这样：

```xml
<!-- Cinder RBD 直挂盘片段：绕过宿主机文件系统与本地页缓存 -->
<disk type='network' device='disk'>
  <driver name='qemu' type='raw' cache='none' discard='unmap' io='native'/>
  <auth username='cinder'>
    <secret type='ceph' uuid='457eb676-33da-42ec-9a8c-9293d545c337'/>
  </auth>
  <source protocol='rbd' name='volumes/volume-55667788-aabb-ccdd-eeff-001122334455'>
    <host name='10.10.2.11' port='6789'/>
    <host name='10.10.2.12' port='6789'/>
    <host name='10.10.2.13' port='6789'/>
  </source>
  <target dev='sda' bus='scsi'/>
  <address type='drive' controller='0' bus='0' target='0' unit='0'/>
</disk>
<controller type='scsi' index='0' model='virtio-scsi'>
  <driver queues='4' iothread='1'/>
</controller>
```

对照这份 XML，我们可以一口气讲透四个决定虚拟磁盘性能与可靠性的核心旋钮。

第一是 `<auth>` 里的 `<secret type='ceph' uuid='...'/>`：Nova 绝不会把明文 Ceph keyring 密钥写死进每台虚机的 XML 文件里，而是预先在 `libvirt` 里登记一个受控的 `secret` 对象，XML 里只引用 UUID。

排查「虚机热迁移或冷迁移到一台新计算节点后起不来，报错 RBD auth failed」时，第一件事就是登到新节点敲 `virsh secret-list`，核对它上面是不是漏发了这个 UUID。

第二是 `<driver>` 里的 `type='raw'` 和 `cache='none'`：Ceph RBD 本身原生支持写时复制快照和克隆（底层机理见 [[中间件/Ceph/07 RBD 块存储——快照、克隆与 Kubernetes CSI|RBD 块存储]]），不需要再叠一层 `qcow2` 元数据，直接用读写路径最短的 `raw` 即可。

至于 `cache` 模式，在 OpenStack 场景下你只需要掌握下面这几条选型边界：

- `none`：启用 `O_DIRECT` 绕过宿主机 Linux 页缓存，是 Ceph RBD 等自带多副本与可选客户端缓存的共享后端默认首选，既省内存又避免热迁移缓存失步。
- `writeback`：读写都走宿主机页缓存并异步写入磁盘，适合纯本地盘且能容忍宿主机突然掉电丢失少量未刷盘数据的场景。
- `writethrough`：写操作同步穿透到后端而读操作走页缓存，是不确定后端语义时的稳妥备选。
- `directsync` 与 `unsafe`：前者读写全绕过页缓存极少用于常规业务，后者完全忽略刷盘指令，只允许出现在可随时丢弃的测试环境。

第三是 `bus='scsi'` 配合 `<controller model='virtio-scsi'>`：老式的 `virtio-blk` 虽然路径短，但受 PCI 槽位约束单机通常只能挂二十多块盘（`vda` 至 `vdz` 一带），也不如 SCSI 命令集完整。

现代 OpenStack 新建镜像普遍建议在 Glance 属性里声明 `hw_disk_bus=scsi` 与 `hw_scsi_model=virtio-scsi`：它不仅能挂上百块数据盘，还能原生支持 `discard='unmap'`（让虚机里的 `fstrim` 真正把释放的空闲块还给 Ceph 池回收空间），并且支持像上面 XML 里那样开启 `queues='4'` 多队列和独立 `iothread='1'`。

第四是别忘了在 XML 里认出 `iothread` 背后的代偿逻辑，以及在线热插拔的常见坑。

如果某台重 IO 虚机没配 `virtio-scsi` 和独立 `iothread`，磁盘阻塞操作偶尔会把负责响应 VNC、QMP 和其他外设的 QEMU 主事件循环一并拖卡；而当你在线给虚机执行 `virsh attach-device --live` 或 Cinder 卸载卷（`detach`）时，一定要记住卸载磁盘依赖客户机操作系统配合释放 PCI/SCSI 设备，如果虚机内核正死锁或进程占着挂载点不放，卸载请求就会在 `libvirt` 层超时卡死。

关于 `virtio` 共享环形队列 `vring` 与 `vhost` 内核态 IO 路径的微架构细节，你可以对照 [[Linux/KVM虚拟化与性能工程/04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列|virtio 与 vhost]] 进一步深入。

## 网络设备拼装：Neutron VIF、`os-vif` 与 TAP、网桥、OVS 接线

磁盘接好了，接下来轮到让虚机连通网络的 `<interface>` 拼装。

和存储一样，Nova 自己并不懂得什么是 VXLAN 隧道、什么是 DVR 分布式路由，也不维护二层 MAC 转发表。

当 `nova-compute` 向 Neutron 申请并绑定端口（Port）时，Neutron 会在响应 JSON 里塞回描述宿主机接线方式的关键字段：

```json
{
  "id": "42a1b2c3-4d5e-6f70-8192-aabbccddeeff",
  "mac_address": "fa:16:3e:ab:cd:42",
  "binding:vif_type": "ovs",
  "binding:vif_details": {
    "ovs_hybrid_plug": true,
    "port_filter": true,
    "datapath_type": "system",
    "bridge_name": "br-int"
  }
}
```

拿到这份描述后，`nova-compute` 随即调用独立库 `os-vif`（如 `vif_plug_ovs` 或 `vif_plug_linux_bridge` 插件），由 `os-vif` 在宿主机内核网络栈里把对应的虚拟网线插好，再让 Nova 生成与之匹配的 `<interface>` XML。

**理解计算节点网络排障的第一把钥匙，就是先认清 `os-vif` 到底为你拼出了哪一种物理接线形态。**

在 OpenStack 生产现场，最常碰见的是下图里的三种接线方式：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph H1["1. OVS 混合模式（ovs_hybrid_plug=true）"]
        V1["VM eth0"] --> T1["tap<id>"] --> QBR["Linux bridge qbr<id><br/>（挂 iptables 安全组）"] --> VP["veth: qvb / qvo"] --> BR1["OVS br-int"]
    end

    subgraph H2["2. OVS/OVN 原生直插（ovs_hybrid_plug=false）"]
        V2["VM eth0"] --> T2["tap<id>"] --> BR2["OVS br-int<br/>（conntrack 流表安全组）"]
    end

    subgraph H3["3. SR-IOV 直通（绕过 QEMU/OVS）"]
        V3["VM eth0（VF 驱动）"] --> VF["物理网卡 PCIe VF<br/>（type='hostdev'）"] --> SW["物理交换机"]
    end

    classDef vm fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class V1,V2,V3 vm
    class T1,T2,QBR,VP,VF mid
    class BR1,BR2,SW out
```

图 4 os-vif 在计算节点拼装的三种典型网卡接线形态

从上图中不难看出，同样是「接进 OVS 的 `br-int` 集成网桥」，混合模式比原生直插硬生生多出了一台名叫 `qbr` 的 Linux bridge 和一对名为 `qvb/qvo` 的 veth pair 虚拟网线。

为什么早期非要多绕这一道弯呢？

纯属历史原因：早年 Open vSwitch 的 OpenFlow 流表还无法直接挂载 Linux 内核 `iptables`/`ebtables` 安全组规则，而 Linux bridge 可以，于是社区只好在 `tap` 设备和 `br-int` 之间强行塞进一个 Linux bridge 当「安全组转接头」。

等到后来 OVS 原生支持了 `conntrack` 有状态连接跟踪流表，以及 OVN 逐步取代老代理之后，才得以去掉那多余的一跳，把 `tap` 直接插上 `br-int` 降低转发延迟。

对照着这几种模式在 `virsh dumpxml` 里长什么样子，你一眼就能分辨自己的集群跑在哪一代接线架构上：

```xml
<!-- 形态 1：OVS 混合模式（注意 source bridge 指向 qbr，而不是 br-int） -->
<interface type='bridge'>
  <mac address='fa:16:3e:ab:cd:42'/>
  <source bridge='qbr42a1b2c3-4d'/>
  <target dev='tap42a1b2c3-4d'/>
  <model type='virtio'/>
  <driver name='vhost' queues='4'/>
</interface>

<!-- 形态 2：OVS/OVN 原生直插（直接挂载 br-int，带 virtualport openvswitch） -->
<interface type='bridge'>
  <mac address='fa:16:3e:ab:cd:42'/>
  <source bridge='br-int'/>
  <virtualport type='openvswitch'>
    <parameters interfaceid='42a1b2c3-4d5e-6f70-8192-aabbccddeeff'/>
  </virtualport>
  <target dev='tap42a1b2c3-4d'/>
  <model type='virtio'/>
  <driver name='vhost'/>
</interface>

<!-- 形态 3：SR-IOV VF 直通（绕过内核网桥与 OVS，直接把 PCIe VF 交给客户机） -->
<interface type='hostdev' managed='yes'>
  <mac address='fa:16:3e:ab:cd:42'/>
  <source><address type='pci' domain='0x0000' bus='0x05' slot='0x10' function='0x2'/></source>
  <vlan><tag id='100'/></vlan>
</interface>
```

留意上面三段 XML 里的关键细节。

第一是 `<driver name='vhost' queues='4'/>`：`vhost` 让网络收发包尽量留在内核 `vhost-net` 线程处理，不用每次都切回 QEMU 用户态，配合 `queues='4'` 多队列可以把软中断分散到多个核上。

第二是 `<virtualport>` 里的 `interfaceid`，它就是 Neutron 端口的完整 UUID，OVS `br-int` 和 OVN 控制器靠它把宿主机 `tap` 口和逻辑交换机端口精确绑定在一起。

第三是形态 3 的 `SR-IOV`（`type='hostdev'`）以及未单独贴出的 DPDK `vhost-user`（`type='vhostuser'`，经共享内存 Unix Socket 直连用户态 OVS-DPDK）：它们都是以牺牲部分热迁移便利性或普通安全组特性为代价，换取微秒级延迟和线速吞吐，常见于电信 NFV 和高性能计算场景。

不妨把日常用得最多的 `vhost-net` 和电信级场景常用的 `vhost-user`（DPDK）彻底掰开对比一遍，两者的本质分野其实全在「内存怎么共享」与「收发包靠中断还是靠轮询」这两条路径上。在早期纯用户态 QEMU `virtio-net` 模拟里，虚机每发一个数据包都得先发生 VM Exit 切到内核 KVM、再退回 QEMU 用户态进程读环缓冲、接着调用系统调用把包写进宿主机 `tap` 文件描述符进内核协议栈，光上下文切换和内存拷贝就把小包性能吃掉了一大半。

`vhost-net` 的改进思路是把处理 `virtio` 环形队列 `vring` 的循环直接下沉进宿主机内核线程 `vhost-<pid>` 里：当客户机往队列里塞好包敲响 Doorbell 寄存器时，KVM 借助 `ioeventfd` 直接在内核态唤醒 `vhost-<pid>` 线程收包，完全绕开了 QEMU 用户态；反过来收包完成需要通知客户机时，`vhost-net` 通过 `irqfd` 直接把虚拟中断注入客户机内核，省掉了来回切用户态的开销。不过需要注意，`vhost-net` 的包依然要经过宿主机内核 `sk_buff` 分配、内核中断响应与内核态 OVS datapath 或 Linux bridge，面对千万级 PPS 的 64 字节小包洪峰时，中断风暴和协议栈锁开销依然是绕不过去的天花板。

而 `vhost-user`（DPDK）干脆把整条数据面从宿主机内核里彻底搬到了用户态，在 XML 里对应 `<interface type='vhostuser'><source type='unix' path='/var/run/openvswitch/vhu...' mode='client'/>` 这类片段。虚机启动建链时，QEMU 通过这条 Unix Domain Socket 利用 `SCM_RIGHTS` 控制消息，把客户机整个内存后备文件（通常来自 `hugetlbfs` 大页池，或现代配置里的 `memfd`，且 XML 里必须显式配置 `<memoryBacking><access mode='shared'/></memoryBacking>`）的文件描述符，连同 `vring` 描述符地址偏移和通知用的 `eventfd` 一起移交给用户态的 `ovs-vswitchd`（OVS-DPDK）进程。

一旦完成内存映射握手，`vhost-user` 的转发平面就再也不需要经过宿主机内核协议栈和中断控制器，OVS-DPDK 的 PMD（Poll Mode Driver）线程直接通过 `mmap` 零拷贝读写客户机大页内存里的 `vring` 队列，靠死循环轮询把单核小包吞吐推上千万 PPS 量级。

当然，这套微秒级路径背着四笔非常沉重的工程代价，选型前必须把账算清。第一是算力与功耗代价：PMD 线程永远以 100% 忙轮询独占物理核，即使虚机半夜零流量也绝不让出 CPU，必须配合 `isolcpus` 和 `<emulatorpin>` 与客户机核严格隔离，否则两边互抢会直接造成大面积丢包。第二是强依赖大页与共享内存配置：只要 `flavor` 忘了配大页或 XML 里漏掉 `access mode='shared'`，OVS-DPDK 根本无权映射客户机地址空间，创建虚机时就会直接报错 `vhost_user_init failed` 或启动即断网。

第三是安全组与运维复杂度：用户态 DPDK 端口绕开了 Linux 内核协议栈，传统挂在 `qbr` 上的 `iptables` 安全组彻底失效，必须改用 OVS 用户态 `conntrack`（会消耗额外轮询核）或者把过滤职责外推给物理防火墙和硬件卸载。第四是连接角色选型陷阱：在 `<source ... mode='client'/>` 里由 QEMU 充当客户端主动连向 OVS 创建的服务端 Socket（又称 `dpdkvhostuserclient`），这样哪怕 `ovs-vswitchd` 意外崩溃或计划内升级重启，虚机进程依然存活并在几秒内自动重连恢复转发；而早年相反的 `mode='server'` 一旦 OVS 重启就极易丢失状态，现代生产部署应一律收敛到 `mode='client'` 模式。

落实到计算节点排障时，这两套路径的验证入口也截然不同。跑 `vhost-net` 的虚机，你可以直接通过 `ps -ef | grep vhost-<qemu_pid>` 找到对应的内核转发线程，看它的 CPU 占比和软中断分布，并用 `virsh domifstat` 查虚机网卡的 `rx_drop`、`tx_drop` 有没有持续上涨；而跑 `vhost-user`（DPDK）的虚机，常规内核工具 `ip link` 和 `tcpdump` 在宿主机上压根看不见流量，必须改用 `ovs-vsctl list Interface` 检查 `type` 是否为 `dpdkvhostuserclient`、`statistics` 里的丢包计数以及 `ovs-appctl dpif-netdev/pmd-rxq-show` 观察 PMD 轮询队列有没有负载倾斜。

在涉及虚机热迁移时，还要格外警惕 `vhost-user` 对目标宿主机的一致性要求：目标节点不仅要有同款且余量充足的共享大页池，还必须提前通过 `os-vif` 创建好同路径约定、同队列数和同 MTU 的 `dpdkvhostuserclient` 端口并拉起 PMD 线程，否则源机内存页拷贝到最后切流的一瞬间，新节点上的 QEMU 根本找不到可以接管的 `vring` 后端。相比之下，`vhost-net` 虽然极限 PPS 吞吐不如 DPDK，却能无缝复用 Linux 内核协议栈、常规 `tcpdump` 抓包与成熟的热迁移路径，因此在绝大多数通用云主机与企业微服务场景里，`vhost-net` 配合多队列依然是最省心的默认选择。

在计算节点上验证这根「虚拟网线」有没有插通，不需要去翻几万行 Neutron 日志，下面几条只读命令就能从 XML 一路摸到 `br-int` 的端口身份：

```bash
$ virsh domiflist instance-00000042
 Interface        Type     Source           Model    MAC
-----------------------------------------------------------------------
 tap42a1b2c3-4d   bridge   qbr42a1b2c3-4d   virtio   fa:16:3e:ab:cd:42

$ ip link show master qbr42a1b2c3-4d | grep -E "tap|qvb"
$ ovs-vsctl --columns=name,external_ids list Interface qvo42a1b2c3-4d
name                : "qvo42a1b2c3-4d"
external_ids        : {attached-mac="fa:16:3e:ab:cd:42", iface-id="42a1b2c3-4d5e-6f70-8192-aabbccddeeff", iface-status=active}
```

顺着这三条输出，你能立刻确认：虚机的 `tap` 口挂在哪个网桥、`qvb`/`qvo` 两端有没有 `UP`，以及 `ovs-vsctl` 里的 `iface-id` 是不是真的对应着 Neutron 那个端口 UUID（如果运行的是原生直插模式，把第三条的 `qvo` 换成 `tap` 即可）。

哪怕是虚机在运行期间执行 `openstack server add network` 或热挂一张网卡，底层走的依然是同一条路：先调 `os-vif` 创建宿主机接线，再把 `<interface>` 片段交给 `virsh attach-device --live` 热插进正在跑的 QEMU。

还有一个常在跨宿主机通信时踩中的边界问题需要在这里先立个路标：VXLAN 隧道会把二层以太网帧整个装进 UDP 包里，额外增加约 50 字节封装头。

如果物理交换机和宿主机物理网卡 MTU 还是默认 `1500`，而 `tap`/`qbr`/虚机内部 MTU 没跟着扣掉开销调到 `1450`（或者反过来物理底层没开巨帧 `9000`），立刻就会出现经典的「`ping` 小包丝滑顺畅、`ssh` 拉文件或跑 TLS 握手直接卡死」故障。

至于 OVS 流表、VXLAN VNI、DVR 路由和 `conntrack` 安全组的完整报文走线，会在 [[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|06 Neutron 架构]] 和 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶]] 中全面展开。

## 从 XML 到 QEMU 进程：拉起核对、QMP 后门与三层对账排障

当 `libvirt` 收到这份拼装完毕的 XML 并通过 Schema 校验后，它最后干的事情其实非常直白：把 XML 翻译成一条超长的 `qemu-system-x86_64` 命令行，设置好对应的 Cgroups 切片、SELinux 或 AppArmor 安全标签，然后把进程真正拉起来。

你可以随时在计算节点上用 `ps -ef | grep instance-00000042` 把这台虚机的「真身」揪出来看个究竟（下面为了便于扫读，我把一行超长参数折成了多行并保留了核心片段）：

```bash
/usr/bin/qemu-system-x86_64 \
  -name guest=instance-00000042,debug-threads=on \
  -accel kvm \
  -cpu host,migratable=on \
  -m 8192 \
  -smp 4,sockets=1,dies=1,cores=4,threads=1 \
  -object iothread,id=iothread1 \
  -object secret,id=libvirt-1-storage0-auth0,data=... \
  -blockdev '{"driver":"rbd","pool":"volumes","image":"volume-5566...","cache":{"direct":true}}' \
  -device virtio-scsi-pci,iothread=iothread1,num_queues=4,id=scsi0 \
  -device scsi-hd,bus=scsi0.0,drive=libvirt-1-format,id=scsi0-0-0,bootindex=1 \
  -netdev tap,fds=31:32:33:34,id=hostnet0,vhost=on,vhostfds=35:36:37:38 \
  -device virtio-net-pci,netdev=hostnet0,mac=fa:16:3e:ab:cd:42 \
  -chardev socket,id=charmonitor,path=/var/lib/libvirt/qemu/domain-14-instance-00000042/monitor.sock,server=on \
  -chardev socket,id=charchannel0,path=/var/lib/libvirt/qemu/channel/target/domain-14/org.qemu.guest_agent.0 \
  -vnc 10.10.0.12:0
```

把这段进程参数和前两节的 XML 逐项核对，所有的黑盒感就会瞬间烟消云散：`<domain type='kvm'>` 变成了 `-accel kvm`，`<memory>` 与 `<vcpu>` 变成了 `-m 8192 -smp 4`，`<driver cache='none'>` 变成了 RBD 块设备 JSON 里的 `"cache":{"direct":true}`，多队列 `vhost` 变成了 `fds=31:32:33:34,vhost=on,vhostfds=35:36:37:38`，而 `org.qemu.guest_agent.0` 和 `monitor.sock` 则落成了两个安静挂在宿主机上的 Unix Socket。

正因为这台虚机此刻已经是一个有血有肉的进程，而且带着两个控制套接字，哪怕 OpenStack 控制面完全瘫痪了，你手里依然握着两把不依赖云平台的排障武器：QMP 监视器和 QEMU Guest Agent。

QMP（QEMU Machine Protocol）是面向程序的 JSON 控制协议（它还有一个方便人手敲的兄弟叫 HMP，Human Monitor Protocol），通过 `libvirt` 暴露的 `virsh qemu-monitor-command` 就能直通正在运行的 QEMU 内部，相当于宿主机看虚机脏腑的「X 光机」：

```bash
# HMP 方言：快速看虚机运行状态与每块盘的挂载情况
$ virsh qemu-monitor-command instance-00000042 --hmp "info status"
VM status: running

# QMP 方言：JSON 进、JSON 出，适合直接接入故障取证脚本
$ virsh qemu-monitor-command instance-00000042 '{"execute":"query-kvm"}'
{"return":{"enabled":true,"present":true},"id":"libvirt-41"}

$ virsh qemu-monitor-command instance-00000042 '{"execute":"query-blockstats"}' | head -c 300
```

从这几行返回里你能直接拿到最底层的实证：`query-kvm` 明确返回 `"enabled":true` 才能百分百排除退回纯软件模拟的可能，而 `query-blockstats` 吐出的每块盘 `rd_operations`、`wr_bytes` 和 `flush_total_time_ns` 则是绕过客户机假象直接看宿主机 IO 卡没卡住的铁证。

与 QMP 互补的另一位角色是 QEMU Guest Agent（`qemu-guest-agent`，简称 QGA），它跑在客户机操作系统里面，通过刚才看到的 `org.qemu.guest_agent.0` 虚拟串口和宿主机对话，相当于虚机主动伸出来配合检查的「听诊器」。

你可以用 `virsh qemu-agent-command` 直接验活或查询客户机内部网络状态：

```bash
$ virsh qemu-agent-command instance-00000042 '{"execute":"guest-ping"}'
{"return":{}}
$ virsh qemu-agent-command instance-00000042 '{"execute":"guest-network-get-interfaces"}' | head -c 260
```

有了 QGA，Nova 才能在在线快照前通知客户机内核执行 `guest-fsfreeze-freeze` 把脏页刷盘冻结文件系统，才能实现更安全的关机与密码重置，或者直接问客户机拿到真实网卡 IP。

需要明确的是，它的前提条件是镜像里预先装好并启动了 `qemu-guest-agent` 服务；如果没装，快照就只能做到类似突然拔电源后的「崩溃一致」。

除了直接敲命令查询，理解 QMP 控制套接字（`monitor.sock`）的握手协议与异步事件回调机制，还能帮你看穿很多「为什么 `nova` 状态突然变了」或者「为什么 `virsh` 命令集体卡死」的怪问题。QEMU 在拉起时创建 `monitor.sock` Unix Socket，但它并不会在建立 TCP/Unix 连接的瞬间就接受指令，而是强制经历一段两步握手状态机：客户端刚连上时，QEMU 会主动吐出一条包含版本号和特性清单的问候帧，例如 `{"QMP": {"version": {...}, "capabilities": ["oob"]}}`，此时连接还停留在「能力协商态」；客户端必须先发出 `{"execute":"qmp_capabilities"}` 并收到 `{"return":{}}`，通道才会正式切入可以执行业务指令的「命令执行态」。

这也是为什么生产环境里绝不建议你拿 `socat` 或自己写的 Python 脚本绕过 `libvirt` 直接去连 `monitor.sock`：首先，QEMU 默认只允许一个合法的监控客户端独占接入，平时这把锁牢牢握在 `libvirtd`/`virtqemud` 手里；其次，即使在实验环境直连调试，如果忘了先发 `qmp_capabilities` 握手直接敲查询命令，QEMU 也会冷冷报错拒绝响应，通过 `virsh qemu-monitor-command` 借道 `libvirt` 串行转发才是既安全又合规的通道。

更值得留心的是命令执行队列里的阻塞风险。绝大多数传统 QMP 命令都在 QEMU 的主事件循环里串行处理，假设虚机挂载的远端 Ceph RBD 存储池正发生严重拥塞导致某条刷新或块设备查询指令死等几十秒不返回，整个主事件循环都会被卡死，随后无论是 VNC 刷新还是管理员发出的强制停机命令都会跟着排队失联。为此，现代 QEMU 在 `qmp_capabilities` 中引入了 `oob`（Out-of-Band，带外执行）能力，允许极少数明确支持并发的紧急控制指令在独立 IO 线程里插队执行，避免监控通道在异常状态下彻底变成「哑巴」。

QMP 真正的威力远不止于「一问一答」的主动探测，它更是一条把底层虚机异动实时反向推回 OpenStack 控制面的异步事件神经。顺着同一条已握手的 `monitor.sock` 长连接，QEMU 会在关键状态切换瞬间主动抛出 JSON 异步事件：客户机系统内敲下 `poweroff` 时发出 `SHUTDOWN`，发生重启时发出 `RESET`，热迁移最后冻结源机和放开目标机时发出 `STOP` 与 `RESUME`，磁盘后端写满报错触发策略挂起时发出携带 `action: "stop"` 和 `reason: "enospc"` 的 `BLOCK_IO_ERROR`，硬件看门狗超时则发出 `WATCHDOG`。

这些异步事件在计算节点上会沿着一条清晰的回调链向上传递：`libvirt` 首先消费 QMP JSON 事件并刷新自己内存里的 Domain 状态机，紧接着向通过 `libvirt-python` 注册了监听器的 `nova-compute`（位于 `_lifecycle_event_handler` 一类的生命周期回调分支）推送 `virDomainEvent`，`nova-compute` 再通过 `oslo.messaging` 回写控制面数据库里的 `vm_state` 与 `power_state`。这就是为什么当租户自己在虚机里关机后，OpenStack 控制台无需轮询几分钟，往往一两秒内就会精准变成 `SHUTOFF`。

一旦把这条反向回调链摸透，两类生产怪现象就迎刃而解了。第一类是宿主机本地磁盘写满引发 `BLOCK_IO_ERROR` 后，QEMU 按默认策略把虚机直接挂起在 `paused`（`io-error`）态以保住文件系统不损坏，但假如监控没订阅该事件、`nova-compute` 当时又刚好断连重连漏接了回调，就会出现 OpenStack 控制台还写着 `ACTIVE` 而业务早已完全停摆的严重失步；第二类是 `nova-compute` 事件循环线程被某个卡死的 RPC 或插件堵死时，尽管底层虚机早已关机或重启，控制面状态依然像冻住一样迟迟不更新，此时核对 `virsh list --all` 和 `libvirt` 事件日志立刻就能抓到断点所在。

最后再补一块经常在启动报错里拦住新人的幕后拼图：`libvirt` 在真正 `execve` 拉起 `qemu-system-x86_64` 之前，还会顺手把三道宿主机隔离护栏一并扎紧。第一道是 Cgroups 切片，它会为每台虚机创建独立的 `machine-qemu-*.scope` 目录，把 `vCPU` 权重、磁盘 IO 限速（来自 `flavor` 的 `quota:disk_*`）和 `cpuset` 绑定写入内核控制器；第二道是 sVirt 安全标签（在 RHEL 系依托 SELinux，在 Ubuntu 系依托 AppArmor），`libvirt` 会动态为该虚机分配一组独占标签，打在对应的 `qcow2` 磁盘文件、`tap` 句柄和 `monitor.sock` 上，防止哪怕发生极端 QEMU 逃逸也无法横向读取隔壁租户的磁盘镜像。

第三道则是我们开头提过的 `virtlogd` 管道交接：`libvirt` 会通过 `virtlogd` 代理打开 `/var/log/libvirt/qemu/instance-*.log` 并将只写文件描述符传给 QEMU 的标准输出与串口，既防止恶意客户机在控制台死循环打印日志撑爆宿主机磁盘，也保证了即便主守护进程 `virtqemud` 升级重启，正在运行的虚机也不会因为日志管道断开收到 `SIGPIPE` 而意外崩溃。这三道护栏解释了一个一线运维常踩的怪坑：当你手工把一份备份 `qcow2` 文件复制进 `/var/lib/nova/instances/<uuid>/` 准备拉起虚机，却莫名报错 `Permission denied` 时，即使 `chmod 777` 往往也没用，真正的卡点常常是新文件缺少 `qemu` 属主或正确的 SELinux/AppArmor 上下文标签，交给 `libvirt` 的安全标签管理机制对齐后才能正常启动。

走到这里，我们已经把 OpenStack 层、`libvirt` 层和 QEMU 层三张牌全部摊在了桌上。

为了让你下次接到线上工单时不再乱猜乱翻日志，我把三层排障坐标、状态位置和核心命令收拢成了下面这张表（也是本篇的第二张也是最后一张对比表）。

| 所处层次 | 核心组件 | 权威状态与日志位置 | 核心只读检查命令 | 常见典型故障 |
| :--- | :--- | :--- | :--- | :--- |
| OpenStack 层 | `nova-api`、`nova-scheduler`、`nova-compute`、DB/MQ | Nova 库 `instances` 表、`/var/log/nova/nova-compute.log` | `openstack server show`、`openstack compute service list` | 创建卡在 `scheduling`/`BUILD`、配额报错、state 与 DB 失步 |
| libvirt 层 | `libvirtd` / `virtqemud`、`domain XML`、`secret` | `/etc/libvirt/qemu/*.xml`、`/var/log/libvirt/qemu/*.log` | `virsh list --all`、`virsh dumpxml`、`virsh domblklist`、`virsh domiflist` | XML 校验失败、RBD secret 缺失、热插拔盘失败、持久化定义丢失 |
| QEMU / 宿主机层 | `qemu-system-x86_64`、`/dev/kvm`、QMP、QGA | 进程启动参数、`monitor.sock`、宿主机指标与 Guest 内核 | `ps -ef`、`virsh qemu-monitor-command`、`top`（`%st`）、`iostat -x` | 退化为纯 `qemu` 模拟、CPU steal 飙高、IO 阻塞或 `swap` 失速 |

> [!note] 备注：`virsh destroy` 并不是「温和销毁」，而是「直接拔电源」
> 在用 `virsh` 做应急操作时一定要认准动词含义：`virsh shutdown` 会通过 ACPI 或 Guest Agent 请求客户机正常关机刷盘；而 `virsh destroy` 相当于物理上直接按住电源键或者拔掉插头，对跑着数据库的虚机来说就是一次硬掉电，只在虚机彻底死机无响应且确认风险后再使用。

最后，我们顺着下面这张三层分诊与状态对账流程图，走一遍三类在生产环境里最容易迷惑人的疑难杂症。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["收到报障或巡检异常"] --> B["OpenStack 层：openstack server show<br/>查状态、所在节点与 task_state"]
    B -->|"操作失败/卡在 BUILD"| C["回查控制面三件套与 nova-compute.log"]
    B -->|"状态 ACTIVE 但虚机异常"| D["libvirt 层：virsh list --all 与 dumpxml<br/>核对域存在性、metadata 与 XML 配置"]
    D -->|"DB 为 ACTIVE 但 virsh 无域"| E["状态漂移 / 孤儿记录<br/>对照 Nova DB 与宿主机进程后走对账恢复"]
    D -->|"域存在但配置异常或起不来"| F["查 /var/log/libvirt/qemu/*.log<br/>与 virsh secret-list / os-vif 端口"]
    D -->|"域 running 且 XML 正确"| G["QEMU 层：ps / QMP query-kvm & blockstats"]
    G --> H{"宿主机与后端指标交叉"}
    H -->|"%st 高 / PSI cpu 抖动"| I["转查《vCPU 调度与超分》与混布噪声邻居"]
    H -->|"si/so 飙升 / PSI mem"| J["转查《虚拟机内存》超分与气球"]
    H -->|"QMP 延迟高但本地盘空闲"| K["越界排查 Ceph RBD 重平衡或网络 MTU"]

    classDef l1 fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef l2 fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef l3 fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A,B,C l1
    class D,E,F l2
    class G,H,I,J,K l3
```

图 5 从 OpenStack 报障到 libvirt XML、QEMU 进程与外部后端的分层分诊路径

如上图所示，第一类典型疑难杂症就是「三层状态漂移」。

比如巡检发现 Nova 数据库里记录着某台虚机是 `ACTIVE`，登录对应计算节点敲 `virsh list --all` 却空空如也——这往往是删机半途失败、宿主机异常重启且未自动拉起或者疏散记录未收尾留下的孤儿。

反过来，也有可能 `virsh list --all` 里依然躺着一台 `instance-00000088`，而 Nova 数据库早已标记删除。

面对这两种状态失步，单看任何一层都会得出误判，必须靠 `<metadata>` 里的租户与 UUID 指纹，把 Nova 数据库、`libvirt` 域列表和实际运行中的 QEMU 进程三张表拼在一起做对账，确认它到底是不是活跃业务再决定走 Nova 状态重置还是清理残留。

第二类典型疑难杂症是「证据链走到计算节点尽头，根因却在邻居家」。

举个例子，业务投诉某个虚机的云盘写延迟从 2 ms 猛涨到 40 ms。

我们先查 `openstack server show` 确认虚机和卷都健康且无迁移；下到 `libvirt` 层核对 `virsh dumpxml`，确认走的是 `type='network'` 的 `rbd`、`cache='none'`、`virtio-scsi`，全都规范无误；再通过 QMP `query-blockstats` 确实证实写入变慢。

可紧接着在宿主机敲 `iostat -x` 却发现本地磁盘空闲率几乎为 100%。

此时不要死磕 QEMU，顺着 XML 里的 `<source protocol='rbd'>` 跨出计算节点去查 Ceph 后端，果不其然是某批 OSD 掉盘正在全速做数据重平衡，写放大拖慢了整个存储池。

第三类典型疑难杂症是「虚机自己觉得一切正常，业务却偶发卡顿数秒」。

这种案例往往在 `openstack server show` 和 `virsh dumpxml` 里都干净无瑕（`type='kvm'` 与 `virtio` 都正常），真正暴露真相的是宿主机层 `top` 里的 `%st`（Steal Time）飙升或 `vmstat` 里的 `si`/`so` 内存换入换出抖动。

到了这一步，排查视角就顺理成章地交接回我们在开头划定的边界之外：打开 [[Linux/KVM虚拟化与性能工程/02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争|vCPU 调度与超分]] 或 [[Linux/KVM虚拟化与性能工程/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]]，沿着运行队列竞争、超分比与噪声邻居继续深挖。

**三层排障地图能帮你迅速宣布每一层「无辜」，而一旦本地证据走到头，记得把目光投向图外的网络、存储与调度邻居。**

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack 计算节点的虚拟化拼装链路：它与深挖内核机理的《Linux KVM 虚拟化与性能工程》专栏分工明确，核心聚焦在 `nova-compute` 如何把云平台的 API 概念翻译成 `libvirt` 标准合同，并最终驱动 QEMU 与 KVM 拉起真实进程。

回顾整条脉络，我们先用三个 `/dev/kvm` `ioctl` 和守护进程结构（`libvirtd` 与模块化的 `virtqemud`/`virtlogd`）锚定了三层职责；随后追进 `nova/virt/libvirt/driver.py` 的 `spawn()` 流程，看到 `LibvirtConfigGuest` 如何把 `flavor`、`extra_specs`、`cpu_mode`、UEFI 固件以及 `<metadata>` 溯源指纹物化为 `domain XML`，并强调了为什么绝不能把 `virsh edit` 当作永久配置。

在核心设备拼装侧，存储路径分流为 Glance `_base` 底稿加 `qcow2` 差分链，以及绕过本地页缓存的 Cinder RBD（或 iSCSI 多路径）网络直挂 XML，新环境优先选择 `virtio-scsi` 配合 `discard='unmap'` 与独立 `iothread`；网络路径则由 `os-vif` 接手 Neutron 返回的 `binding:vif_type`，在宿主机上拼出 OVS 混合模式（`qbr` 转接）、OVS/OVN 原生直插或 SR-IOV 直通接线。

最终，`libvirt` 把这份 XML 翻译成一条带着 QMP 与 Guest Agent 套接字的 `qemu-system-x86_64` 进程——把握住「OpenStack 层 → `libvirt` XML 层 → QEMU 与外部后端层」这条分诊与对账主线，计算节点就再也不是排障黑盒。

当计算节点这块地基彻底踩实之后，在下一篇文章 [[云原生/OpenStack/04 Nova 架构与调度——API、Scheduler 与资源模型|04 Nova 架构与调度——API、Scheduler 与资源模型]] 中，我们将再往上抬升一层，看清 `nova-api`、`nova-conductor`、`nova-scheduler` 以及独立出来的 `Placement` 到底是怎么把成百上千台这样的计算节点统一纳管和算账调度的。

## 参考资料

1. OpenStack Nova 官方文档，*Hypervisors (libvirt)* 与 `flavor extra_specs` 配置参考：https://docs.openstack.org/nova/latest/admin/configuration/hypervisors.html
2. OpenStack Nova 源码参考，`nova/virt/libvirt/driver.py` 与 `nova/virt/libvirt/config.py`：https://opendev.org/openstack/nova
3. OpenStack os-vif 官方文档（`vif_plug_ovs`、`vif_plug_linux_bridge`）：https://docs.openstack.org/os-vif/latest/
4. libvirt 官方文档，*Domain XML Format* 与模块化守护进程说明：https://libvirt.org/formatdomain.html
5. QEMU 官方文档，*System Emulation*、*QMP* 与 `qcow2` 镜像格式：https://www.qemu.org/docs/master/
6. Avi Kivity 等，*kvm: the Linux Virtual Machine Monitor*（Ottawa Linux Symposium, 2007）：https://www.linux-kvm.org/page/Documents
7. Rusty Russell，*virtio: towards a de-facto standard for virtual I/O devices*（Ottawa Linux Symposium, 2008）
8. IETF RFC 7348，*Virtual eXtensible Local Area Network (VXLAN)*：https://datatracker.ietf.org/doc/html/rfc7348
