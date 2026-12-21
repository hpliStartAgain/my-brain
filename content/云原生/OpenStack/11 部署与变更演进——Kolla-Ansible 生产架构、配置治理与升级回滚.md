---
title: "11 部署与变更演进——Kolla-Ansible 生产架构、配置治理与升级回滚"
date: 2026-12-16
tags: [OpenStack, 云原生, 运维, 高可用, 软件架构]
keywords: [Kolla-Ansible, 容器化部署, globals.yml, 配置覆盖, 变更路径, SLURP, 滚动升级, Schema回滚, Galera]
aliases: [Kolla-Ansible生产部署, OpenStack升级与回滚, OpenStack部署与变更]
---

# 11 部署与变更演进——Kolla-Ansible 生产架构、配置治理与升级回滚

**摘要：**

在前十篇文章里，我们把 OpenStack 内部的每一个核心服务都拆解了一遍，但这些组件要真正落到机房里稳定运转，首先必须跨越部署、配置变更与版本升级这三道工程关口。本文从部署工具的演进史出发，说明为什么 DevStack、Packstack 和 TripleO 各自退场或收窄边界，而 Kolla-Ansible 凭借镜像级依赖隔离成为生产主流，代价却是配置从声明到进程生效的链条明显变长。随后我们按先画图再敲命令的顺序规划三类节点角色、四张物理网络平面、三层高可用控制面与 Ceph 分离部署边界，深入拆解 `globals.yml`、`/etc/kolla/config/` 四级配置覆盖、容器启动期 `config.json` 与 `kolla_start` 渲染注入机制，以及热重载与容器重建的触发条件和跨服务重启影响。接着文章直面线上最常撞上的两类棘手问题：为什么「改了配置却没生效」，以及为什么大版本升级常常「回不去」。我们通过 `docker inspect`、`stat` 与 `md5sum` 核验变更路径上的四类断裂点，并结合 OpenStack SLURP 节拍、数据库 `expand / migrate / contract` 三阶段无损升级以及 `upgrade_levels` RPC 版本固定契约，划清「声明回滚」与「事实回滚」的硬边界。

## 从脚本到容器：为什么 OpenStack 部署工具终究要走上依赖隔离之路

今天我和你分享的主题是：OpenStack 的生产级容器化部署（Kolla-Ansible）、多级配置覆盖治理，以及现场变更与 SLURP 升级中的回滚边界。

在前面十篇文章中，我们已经沿着自底向上的顺序，走完了 OpenStack 全景、控制面三件套、虚拟化地基、Nova、Neutron、Cinder、Glance 和 Swift。

不过，相信你在读完这些组件原理之后，心里一定浮起过一个最现实的工程问题：一个动辄包含几十个服务、上百份配置文件、还要同时维护 MariaDB、RabbitMQ、HAProxy 和 Ceph 对接关系的庞大云平台，我们究竟该用什么方法把它可靠地装到物理机上，而且保证三个月后还能安全地改配置、一年后还能平滑地升级版本？

很多人刚接触 OpenStack 时严重低估了这件事的难度，甚至误以为「把部署脚本跑通」就是大功告成，其实只要回头看一眼过去十几年 OpenStack 部署工具的兴衰史，就会发现整部演进史就是一部与「复杂性」搏斗的血泪史。

最早在 2011 年前后出现的工具叫 DevStack，它本质上是一个用 Shell 脚本串起来的源码安装合集，把 `git clone`、`pip install`、建库和拉起进程全塞进单台机器里，几十分钟就能搭出一套学习实验环境。

但是 DevStack 从诞生的第一天起就划清了自己的红线：它是一份「可执行的开发文档」，绝对不能碰生产环境——它的脚本并不幂等，在同一台机器上跑第二遍经常报错；它会直接修改宿主机的系统用户和内核配置；一旦跑完，那台宿主机就已经被各种全局 Python 包污染得「回不去了」。

在 DevStack 之外，不少团队在早期还走过纯手工照文档部署的路，结果很快撞上了三堵墙：第一是不可重复，三个月后想扩一套同样的环境，没人记得当时改过哪个隐藏参数；第二是不可升级，从 N 版升到 N+1 版几乎等于推倒重装，逼得大量老集群停在过期版本上不敢动弹；第三是不可回滚，配置改坏了只能靠工程师凭记忆手工改回。

为了摆脱手工噩梦，Red Hat 阵营曾力推过 Packstack 与 TripleO（OpenStack on OpenStack）两条配置管理路线，前者用 Puppet 模块封装各服务安装，后者干脆用一套预装的 OpenStack（Undercloud）加上 Ironic 和 Heat 去编排部署真正的业务云（Overcloud）。

可是 Puppet 模块解决的是「配置怎么写一致」，并没有解决 OpenStack 最棘手的「跨服务 Python 依赖冲突」，每个大版本发布都要同步适配几十个模块的兼容性，而 TripleO 更是把部署工具本身变成了另一套同样难运维的分布式系统——最终在 2023 年前后，Packstack 和 TripleO 相继退出主流维护舞台。

几乎在同一时期成长起来并一直服役至今的两大生产级部署工具，是走容器化路线的 Kolla-Ansible 和走系统包加 LXC/systemd 路线的 OpenStack-Ansible（OSA）。

如果把手工、脚本与以 Kolla-Ansible、OSA 为代表的声明式自动化放在同一张坐标轴里比较，你会看清一条贯穿整个运维工程的演进规律。

| 部署形态与代表工具 | 交付与隔离载体 | 一致性保证 | 变更生效路径长度 | 排障与回滚特征 |
| :--- | :--- | :--- | :--- | :--- |
| 手动部署（逐台改文件） | 宿主机 OS 全局包与 `/etc/<svc>` | 完全依赖操作者细心 | 最短（改完即重启） | 排查最直观，但极易漂移且无法成批回滚 |
| 脚本部署（DevStack 等） | 批处理 Shell / 源码直接装机 | 依赖脚本维护与环境洁净度 | 中等（跑脚本加重启） | 重复执行易报错，不适合带状态生产演进 |
| 声明式配置管理（OpenStack-Ansible） | 系统包 + LXC / systemd 隔离 | 强（Ansible 幂等角色） | 较长（角色渲染到宿主/LXC） | 暴露参数极彻底，但依赖解析仍绑系统包且学习曲线陡 |
| 声明式容器化（Kolla-Ansible） | Docker / 容器镜像（binary 或 source） | 最强（镜像固化依赖与版本标签） | 最长（声明到容器重载有多跳） | 升级等于换镜像标签，但排查隔着一层容器抽象 |

从这张表里不难看出，**Kolla-Ansible 最终赢得新部署主流市场，不是因为它「安装最快」，而是因为它把部署工具最值钱的资产——可重复性与可控的升级成本曲线——做到了最优平衡。**

具体来说，它一次性击中了 OpenStack 部署的三个死穴：

第一，它终结了全局 Python 依赖地狱。每个服务连同它严格锁死的 Python 依赖库被封装进独立的容器镜像里，宿主机上不再需要共存几十套相互冲突的库版本，爆炸半径从整台宿主机收缩到了单个容器。

第二，它让代码级升级和回滚终于有了物理载体。升级一个服务变成了把镜像标签从 `:2023.1` 切换到 `:2024.1` 并滚动重建容器，一旦发现纯代码缺陷，理论上只需把标签切回旧版本即可，而不用指望配置管理脚本去做脆弱的逆向卸载。

第三，它解耦了宿主机发行版与 OpenStack 版本节奏。无论是 Ubuntu 还是 Rocky Linux，宿主机只需提供合格的内核、容器运行时、Python 与时间同步服务。

不过需要明确的是，工具进化从来不会消灭复杂性，只会转移复杂性：Kolla-Ansible 帮你挡住了依赖冲突，代价却是「你改了一行配置声明」与「容器里的 Python 进程真正读到这行配置」之间隔了好几跳——而这正是我们后文要重点拆解的「变更路径断裂」根源。

顺带提一句选型：如果你的团队熟悉 Docker 生态、追求简洁标准的维护节奏且不需要大改 OpenStack 源码，Kolla-Ansible（搭配默认的 `binary` 镜像）是务实首选；只有当团队深度掌控 Ansible 角色体系、且受限于严苛合规无法使用上游预构容器镜像时，才需要评估 OpenStack-Ansible。

## 生产架构设计：在敲下第一条 deploy 命令前先画清节点、平面与故障域

搞定了部署工具选型之后，下一步千万别急着去敲 `kolla-ansible deploy`。在真实生产环境里，大半难以挽回的架构故障早在敲下第一条部署命令之前就已经埋下——控制节点给得太寒酸、四张网络平面挤在同一张物理网卡上、管理网直接暴露在办公网里，后面再怎么调参数都只是在歪地基上补腻子。

一套标准生产级 OpenStack 集群的节点角色通常拆成三类：控制节点（`control`）、计算节点（`compute`）与存储节点（`storage`，通常独立运行 Ceph OSD）。

控制节点最少必须部署 `3` 台，这不是拍脑袋的经验数，而是由底层的法定人数（Quorum）数学硬性决定的：MariaDB Galera 同步多主集群与 RabbitMQ 集群（尤其启用 Quorum Queue 时）都要求存活节点严格超过半数才能安全处理写入，2 台节点坏 1 台立刻失锁停写，而 3 台节点坏 1 台仍可维持多数派运转（5 台虽可容忍坏 2 台，但运维复杂度和收益边际递减，绝大多数集群停在 3 台）。

在规格估算上，很多初学者容易误判「控制面不跑客户虚拟机，随便给几核小虚机就行」，其实控制面承载着全集群所有服务的心跳、数据库写入、消息总线、HAProxy 与监控代理，任何一次批量开机风暴或全量状态回写都会瞬间打满 CPU 和磁盘 IOPS。作为参考起点，支撑百台以内计算节点的中小规模控制节点，通常建议不低于 `32 vCPU / 128 GB` 内存配 SSD 系统盘，并且按「最坏事件风暴」（如同时创建上百台实例、全网状态同步尖峰）而不是平时闲置均值来留余量。

节点角色定好，接下来必须按流量的「脾气」拆分四张独立网络平面，绝对不能把所有流量糊在一对网卡上：

1. 管理网（Management，`1–10 Gbps`）：承载数据库复制、RabbitMQ 心跳、服务内部 RPC 以及 Ansible 部署通信。这条网络带宽要求不高，但对丢包与延迟极度敏感，安全信任等级最高，绝不允许直接暴露到办公网或公网。
2. 外部与 API 网（External / API，`1–10 Gbps`）：承载用户访问 Horizon、Keystone 和各服务 API 的南北向流量，以及浮动 IP 的物理出口。
3. 隧道网（Tunnel / Overlay，`10–25 Gbps`）：承载跨计算节点的 VXLAN 或 Geneve 租户东西向封装流量，突发并发大，如果挤占管理网，一个租户的压测就能把 Galera 心跳踢断。
4. 存储网（Storage，`25 Gbps` 起）：承载 Cinder 卷读写、Glance 镜像下载以及 Ceph OSD 之间的数据恢复复制。存储流量属于持续的大块吞吐且最怕抖动，单独走物理网卡与独立 VLAN 是生产底线。

说到这里，我必须提前给你排掉新手部署 Kolla-Ansible 时排名第一的报错坑：用来接外部 Provider 网络或浮动 IP 的 `neutron_external_interface` 物理网口，在宿主机上必须是一块没有配置任何 IP 地址的「空网卡」，因为部署阶段 Kolla-Ansible 会把它直接划进 OVS 的 `br-ex` 网桥接管二层转发，装机时习惯性配了静态 IP 的网卡必定冲突失败。

把三层高可用拼装——有状态集群（Galera ×3、RabbitMQ ×3）、无状态多活 API（`nova-api` / `neutron-server` / `keystone` 等每台一份）、入口 Virtual IP（Keepalived VRRP 漂移 VIP + HAProxy 转发）——和分离部署的计算节点、Ceph 存储集群画到一起，就是图 1 这张标准的生产架构拓扑。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    USER["外部用户 / CLI / SDK"] --> VIP["Keepalived 漂移 VIP<br/>（内部 API VIP / 外部 API VIP）"]

    subgraph CTRL["控制节点集群 ×3（独立管理网 + API 网）"]
        direction TB
        VIP --> HA["HAProxy ×3（四层/七层负载分发）"]
        HA --> API["无状态服务多活<br/>nova-api / neutron-server / keystone / glance / cinder-api"]
        API --> GAL["MariaDB Galera ×3（同步多主 Quorum）"]
        API --> RMQ["RabbitMQ ×3（集群 / Quorum 队列）"]
    end

    subgraph COMP["计算节点池 ×N（按 AZ 与机柜划分故障域）"]
        CMP["nova-compute + libvirt/KVM<br/>Neutron openvswitch-agent"]
    end

    subgraph STOR["独立存储集群（Ceph cephadm 管理）"]
        CEPH["Ceph MON / MGR / OSD<br/>（CRUSH 故障域与计算 AZ 对齐）"]
    end

    RMQ <-->|"管理网（1–10 Gbps）"| CMP
    CMP <-->|"隧道网 VXLAN（10–25 Gbps）"| CMP
    CMP <-->|"存储网 RBD（25 Gbps+）"| CEPH
    API -.->|"镜像/卷元数据对接"| CEPH

    classDef entry fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef stateless fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef stateful fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ext fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class USER,VIP,HA entry
    class API stateless
    class GAL,RMQ stateful
    class CMP,CEPH ext
```

图 1 Kolla-Ansible 三节点控制面高可用与计算、存储分离生产拓扑

如上图所示，整座架构真正的分水岭藏在控制节点内部的 `API` 层与 `Galera / RabbitMQ` 层之间：分界线以上的无状态服务只要加机器就能线性扩容多活，分界线以下的有状态集群才是整个高可用设计最吃功夫的深水区。

同时，集群部署完绝不等于「HA 已经生效」——在正式交付业务前，必须至少做一轮破坏性切换演练，比如直接断电或隔离一台控制节点，实测验证 VIP 是否顺利漂移、API 探活是否不断、Galera 和 RabbitMQ 能否在失去一个成员时维持多数派读写，以及节点恢复后是否自动归队。

在计算与存储的关系上，还需要额外明确两条架构边界。

第一条是 OpenStack 与 Ceph 的对接范围：在典型的生产组合里，Glance 把镜像存进 Ceph RBD 池以利用写时复制（COW）实现秒级拉起实例；Cinder 以 RBD Driver 对接卷类型（Volume Type，例如把高性能 SSD 池和普通 HDD 池映射为不同的卷类型供用户按需挑选）；而 Nova 是否开启 `images_type=rbd` 把实例根盘/临时盘也放进 Ceph，则是一道典型的权衡题——放进 Ceph 可以让热迁移省去跨节点拷盘大幅提速，代价是临时盘 I/O 变成网络读写，对本地高 IOPS 极敏感的业务需改用本地 NVMe 盘或独立聚合池。

第二条是超融合与分离部署的边界：把 Ceph OSD 和 `nova-compute` 混部在同一台物理机上（超融合）虽然省掉了独立存储节点成本，却会造成故障域和资源域的双重耦合——一台机器上虚拟机的 I/O 风暴会拖慢 OSD，OSD 故障后的 Recovery 流量又会反过来抢占虚拟机的 CPU 和网卡。

正因为如此，社区早在 Victoria 版本前后就已经移除了 Kolla-Ansible 内置的 Ceph 部署功能，转而推荐用 `cephadm` 独立部署和升级 Ceph（详见 [[中间件/Ceph/10 集群部署实战——cephadm 与生产规格设计|Ceph 集群部署实战]]），OpenStack 侧只保留密钥环、用户和池名这几份「连接配置」，让计算云和存储底座各自按独立的发布节拍演进。

此外，当单套控制面管理的计算节点突破数百台迈向千台量级时，就必须提前规划 Nova Cells v2 拆分与物理可用区（AZ）划分，让计算 AZ 和 Ceph CRUSH 故障域（机柜、机房）一一对应起来，把单次硬件或交换机故障的爆炸半径牢牢关在单个故障域内。

## Kolla-Ansible 部署与配置覆盖分层：从 globals.yml 到容器内生效的完整链路

架构图定稿之后，我们就可以带着清晰的边界走进 Kolla-Ansible 的实操流程了。

先从宏观上看清一条完整的部署流水线，我把从准备宿主机、生成密钥、渲染配置到容器启动冒烟的全流程画成了图 2。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["1. 宿主机前置准备<br/>内核 / Docker / chrony 校时"] --> B["2. kolla-genpwd<br/>生成 /etc/kolla/passwords.yml"]
    B --> C["3. 编写 globals.yml、multinode<br/>与 /etc/kolla/config/ 覆盖文件"]
    C --> D["4. bootstrap-servers & prechecks<br/>收敛 OS 状态并校验端口/网卡"]
    D --> E["5. pull & deploy<br/>Jinja2 渲染 /etc/kolla/<svc>/<br/>拉镜像并启容器"]
    E --> F["6. post-deploy<br/>生成 admin-openrc.sh"]
    F --> G["7. 冒烟验证与归档基线<br/>镜像/网络/虚机/浮动IP/卷"]

    classDef prep fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef exec fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef done fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A,B,C prep
    class D,E exec
    class F,G done
```

图 2 Kolla-Ansible 声明式部署流水线与配置生成顺序

如上图所示，Kolla-Ansible 把「操作系统准备」（`bootstrap-servers`）和「服务容器编排」（`deploy`）拆成了两个独立阶段，中间还插了一道类似 `kubeadm` 的预检查关卡 `prechecks`。

前置准备里最容易被轻视却后患无穷的一步是 chrony/NTP 时间同步：MariaDB Galera 和 RabbitMQ 集群、以及 Keystone Fernet Token 轮换都对时钟漂移极其敏感，任何一台控制节点的时钟差出几秒钟，就可能在部署后引发难以捉摸的认证 `401` 或集群分裂。

而 `/etc/kolla/passwords.yml` 由 `kolla-genpwd` 随机生成了全套数据库、消息队列、服务账号和加密密钥，部署前必须立即纳入安全的凭据管理系统或加密仓库保管，一旦丢失，整座云平台的内部认证钥匙就再也无法重建。

接下来我们逐段解读主配置文件 `/etc/kolla/globals.yml` 里真正决定生产架构命运的那几组参数：

```yaml
# 1. 基座发行版与版本锁定
kolla_base_distro: "ubuntu"
kolla_install_type: "binary"
openstack_release: "2024.1"
docker_registry: "registry.internal.example.com:5000"
docker_namespace: "kolla"
config_strategy: "COPY_ALWAYS"

# 2. 四张物理网络平面显式分离（生产环境绝不可全沿用默认值）
network_interface: "bond0.100"             # 管理网（Galera / RabbitMQ / RPC）
api_interface: "bond0.101"                 # 内部 API 网
tunnel_interface: "bond0.102"              # VXLAN 隧道网
neutron_external_interface: "bond1"        # 外部网（必须无 IP 地址）

# 3. 高可用 VIP 与按需开启的服务开关
kolla_internal_vip_address: "10.0.100.10"
kolla_external_vip_address: "10.0.200.10"
enable_haproxy: "yes"
enable_keystone: "yes"
enable_glance: "yes"
enable_cinder: "yes"
cinder_backend_ceph: "yes"
enable_neutron_provider_networks: "yes"
nova_compute_virt_type: "kvm"
```

这段配置其实就是上一节架构图的声明式翻译。请特别留意 `config_strategy: "COPY_ALWAYS"` 与 `network_interface` 这两组参数：`globals.yml` 的默认模板里 `api_interface` 和 `tunnel_interface` 都偷偷指向了 `network_interface`，那是给单网卡演示机准备的省事默认值，生产环境必须显式拆开；而 `config_strategy: "COPY_ALWAYS"` 则规定了每次启动容器时，`kolla_start` 入口脚本都会核对 `/etc/kolla/<service>/` 挂载进来的新配置并强制覆盖容器内部 `/etc/<service>/` 的实际文件，保证配置变更确实能落地。

说到这里，我们非常有必要掀开容器镜像的盖子，看一眼 Kolla-Ansible 究竟是怎么把宿主机上渲染出来的配置文件「塞进」运行中的容器进程里的——理解了这一层，你就彻底看懂了容器重启、热重载与 `config_strategy` 的所有行为边界。

在 Kolla-Ansible 执行 `deploy` 或 `reconfigure` 之后，每个服务的宿主机目录 `/etc/kolla/<component>/` 里除了渲染好的 `nova.conf` 之外，还一定躺着一份极其关键的启动契约文件 `config.json`。下面是一份经过裁剪的 `/etc/kolla/nova-compute/config.json` 典型结构：

```json
{
    "command": "nova-compute",
    "config_files": [
        {
            "source": "/var/lib/kolla/config_files/nova.conf",
            "dest": "/etc/nova/nova.conf",
            "owner": "nova",
            "perm": "0600"
        },
        {
            "source": "/var/lib/kolla/config_files/nova-compute-custom/*",
            "dest": "/etc/nova/",
            "owner": "nova",
            "perm": "0600",
            "optional": true
        }
    ],
    "permissions": [
        {
            "path": "/var/log/kolla/nova",
            "owner": "nova:nova",
            "recurse": true
        }
    ]
}
```

可以看到，Kolla 并没有把渲染出来的 `nova.conf` 直接一对一 bind mount 到容器的 `/etc/nova/nova.conf`，而是把整个宿主机 `/etc/kolla/nova-compute/` 目录以只读方式挂载到容器内部的 `/var/lib/kolla/config_files/`。等容器一启动，真正作为入口脚本跑起来的并不是 `nova-compute` 本体，而是 Kolla 基础镜像自带的 `kolla_start`（底层调用 Python 脚本 `kolla_set_configs`），它按四个步骤完成启动期配置注入：

第一步，读取容器环境变量 `KOLLA_CONFIG_STRATEGY`，判断本次执行 `COPY_ALWAYS` 还是 `COPY_ONCE` 策略。

第二步，解析 `/var/lib/kolla/config_files/config.json` 里的 `config_files` 数组，把配置源文件按通配符逐一复制到容器可写层的 `dest` 目标路径（如 `/etc/nova/nova.conf`）；如果开启了 `optional: true`，源目录为空时也不会报错阻断启动。

第三步，依据 `owner`、`perm` 和 `permissions` 数组递归修正配置文件与日志目录（如 `/var/log/kolla/nova`）的属主属组——线上经常遇到的 `PermissionError: [Errno 13] Permission denied: '/var/log/kolla/nova/nova-compute.log'`，多半就是宿主机上曾有人用 `root` 临时改写过日志目录或配置权限，导致非 `root` 服务账号无法读写。

第四步，全部拷贝和权限校验通过后，入口脚本通过 shell `exec` 命令拉起 `command` 字段里指定的 `nova-compute` 进程，直接替换掉原本的入口 Shell 成为容器内的 `PID 1`，确保后续 `docker stop` 发出的 `SIGTERM` 信号能精准送达服务进程本身。

理清了这四步，你就能一眼看出 `COPY_ALWAYS` 和 `COPY_ONCE` 的本质差别：`COPY_ONCE` 仅在容器内目标路径尚不存在时执行复制，一旦容器曾经启动过哪怕一次，即便你后来更新了宿主机 `/etc/kolla/nova-compute/nova.conf` 并重启容器，`kolla_start` 也会悄悄跳过复制，导致老配置死死粘在容器可写层里；而生产默认的 `COPY_ALWAYS` 则会在每次容器启动瞬间强制用 `/var/lib/kolla/config_files/` 的最新文件覆盖 `/etc/nova/nova.conf`，保证「只要重启/重建容器，配置必定同步刷新」。

不过，这里紧接着就引出了一个更细的工程问题：我在宿主机执行完 `kolla-ansible reconfigure` 之后，到底什么时候会触发「无损热重载」，什么时候又会触发「容器销毁重建」？

其实 Kolla-Ansible 内部调用的 `kolla_container` Ansible 模块会为每个容器计算一组指纹哈希（`config_hash` 与容器定义差异）：它不仅对比渲染后的 `/etc/kolla/<component>/` 配置内容和 `config.json` 是否变化，还会对比镜像 digest、环境变量、挂载卷列表、监听网络模式以及特权标志。具体触发边界可以按两类情况清晰区分：

第一类是无中断热重载或平滑切换：只适用于明确支持动态重读配置且进程入口未变的极少数场景（例如 HAProxy 修改后端规则或超时配置时，通过 `haproxy -sf` 拉起新工作进程接管新连接并优雅排空旧连接，或者运行在 Apache/mod_wsgi 前端的服务在配置允许下触发 `reload`）。然而需要明确的是，在 Kolla-Ansible 的默认行为里，绝大多数 OpenStack Python 服务（如 `nova-api`、`nova-compute`、`neutron-server`、`cinder-volume`）并不依赖复杂的 `SIGHUP` 热重载去更新数据库连接池、RPC 线程数或 `oslo.config` 项，而是采取更简单可靠的「检测到配置哈希变更即重建或重启容器」。

第二类是容器重建与重启：只要环境变量、镜像标签、挂载卷、端口、`config.json` 命令或者默认 `COPY_ALWAYS` 下的核心配置文件发生改动，`kolla-ansible reconfigure` 就会触发对应的 handler 执行 `recreate_or_restart_container`。这时很多刚接触 Kolla 的工程师都会紧张地问一句：重建 `nova_compute` 容器会不会把我这台物理机上正在跑的几十台业务虚拟机全部杀掉？答案是不会——因为 Kolla-Ansible 特意把管理编排进程 `nova_compute` 和持有 QEMU 虚拟化进程的 `nova_libvirt` 拆成了两个生命周期完全独立的容器（宿主机上还共享了 `/var/lib/nova/instances` 与 libvirt Socket），重启或升级 `nova_compute` 只会短暂中断这台节点接纳新的开机、迁移 API 指令，存量业务虚拟机依旧安稳跑在 `nova_libvirt` 拉起的 QEMU 进程里不受影响；当然，如果改的是 `nova_libvirt` 本身的配置或镜像，则必须格外谨慎评估重启窗口。

顺着这个思路，你可以把日常维护里会碰到的另外三类服务重启边界也一并记清：第一，网络数据面的 `neutron_openvswitch_agent` 与底层 `openvswitch_vswitchd` 容器同样相互解耦，重启 agent 短暂影响新端口绑定与流表刷新，但存量虚机报文仍沿内核 OVS datapath 正常转发（前提是不要误动 `openvswitch_vswitchd` 或重启时触发流表全清）；第二，有状态中间件 `mariadb` 和 `rabbitmq` 的变更必须严守串行滚动重启（`serial: 1`）纪律，每重启一台控制节点都要人工核验 `wsrep_local_state_comment = Synced`（或 RabbitMQ 节点完成 `await_startup` 且无分区告警）之后才放行下一台，一旦三台同时重启就等同于主动打瘫全集群控制面；第三，想在真正重启前先看一眼 Kolla-Ansible 会把配置文件和 `config.json` 渲染成什么样，可以单独执行 `kolla-ansible -i multinode genconfig`，这个动作只会在宿主机 `/etc/kolla/<component>/` 生成新文件而不碰任何运行中的容器，方便你先做 `diff` 复核再决定是否触发 `reconfigure`。

不过需要提醒一处 `genconfig` 的隐藏副作用：虽然它不主动重启容器，但它已经改写了宿主机 `/etc/kolla/<component>/` 目录下的真实文件；如果某台机器恰巧因为 OOM 或硬件断电导致容器异常重启，`COPY_ALWAYS` 会立刻把这份尚未正式放行的半成品配置吞进内存里。因此 `genconfig` 只适合紧跟着 `reconfigure` 之前的短窗口预演，平时做纯只读差异审查仍然要优先用 `--check --diff`。

在主机角色清单 `multinode` inventory 里，Kolla-Ansible 通过主机组把「机器物理身份」和「服务角色」完全解耦：

```ini
[control]
ctrl01 ansible_host=10.0.100.11
ctrl02 ansible_host=10.0.100.12
ctrl03 ansible_host=10.0.100.13

[network]
ctrl01
ctrl02
ctrl03

[compute]
cmp01 ansible_host=10.0.100.21
cmp02 ansible_host=10.0.100.22

[monitoring]
ctrl01
ctrl02
ctrl03

[deployment]
localhost ansible_connection=local
```

可以看到，控制节点 `[control]` 里只要写满 3 台机器，Kolla-Ansible 就会自动编排三节点 Galera、RabbitMQ 与 Keepalived 集群，以后需要横向扩容计算节点时，也只需要在 `[compute]` 组里追加新主机行并配合 `--limit` 对增量节点执行 `bootstrap-servers`、`prechecks` 和 `deploy` 即可。

不过，光靠 `globals.yml` 远不足以表达生产环境里上百项服务级调优（比如 `nova.conf` 的内存超分比、`neutron` 的 MTU、`mysqld` 的 `max_connections`），于是 Kolla-Ansible 设计了一套按粒度从粗到细的 `/etc/kolla/config/` 自定义配置覆盖分层机制（借助 Ansible `merge_configs` 模块合并）。

理解这套层级优先级，就能避开日后绝大多数「明明改了配置却毫无反应」的冤案，我把它的合成顺序画成了图 3。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    L0["优先级 0（最低）：Kolla-Ansible 内置角色 Jinja2 模板<br/>生成基础服务配置"] --> L1["优先级 1：/etc/kolla/config/global.conf<br/>（全局通用选项，跨所有服务生效）"]
    L1 --> L2["优先级 2：/etc/kolla/config/<service>.conf<br/>（例如 nova.conf，覆盖该服务全部组件）"]
    L2 --> L3["优先级 3：/etc/kolla/config/<service>/<component>.conf<br/>（例如 nova/nova-compute.conf，仅覆盖指定组件）"]
    L3 --> L4["优先级 4（最高）：/etc/kolla/config/<service>/<hostname>/<component>.conf<br/>（例如 nova/cmp01/nova-compute.conf，仅单台灰度节点生效）"]
    L4 --> OUT["渲染产出宿主机 /etc/kolla/<component>/<conf><br/>再经 config.json 挂载复制进容器 /etc/<service>/"]

    classDef base fill:#44475a,stroke:#6272a4,color:#f8f8f2
    classDef layer fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef high fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class L0 base
    class L1,L2,L3 layer
    class L4 high
    class OUT out
```

图 3 Kolla-Ansible 的多级配置覆盖合成优先级（以 Nova 组件为例）

如上图所示，真正被写进容器里供进程读取的那份配置文件，是内建模板与四层覆盖文件按顺序逐层 `merge_configs` 合并出来的结果，下层同名配置项会直接盖掉上层的值。

举个实际调优的例子，假设我们要全局把 Nova 默认内存超分比设成 `1.2`，同时只在 `cmp01` 这台节点上做灰度开启 `DEBUG` 日志，对应的目录写法就是下面这样：

```ini
# /etc/kolla/config/nova.conf（作用于全部 nova 组件）
[DEFAULT]
ram_allocation_ratio = 1.2
resume_guests_state_on_host_boot = True

# /etc/kolla/config/nova/cmp01/nova-compute.conf（仅作用于 cmp01 的 nova-compute）
[DEFAULT]
debug = True
```

这套分层机制直接把「灰度调参」变成了天然的目录结构：修改单机目录后只需跑一条 `kolla-ansible -i multinode --limit cmp01 -t nova reconfigure`，既不会惊动其他计算节点，也不会把临时调试开关污染进全局配置里。

接着我们执行部署链条里的关键命令：

```bash
$ kolla-ansible -i multinode bootstrap-servers
$ kolla-ansible -i multinode prechecks
$ kolla-ansible -i multinode pull
$ kolla-ansible -i multinode deploy
$ kolla-ansible -i multinode post-deploy
```

上面五条命令各自职责清晰：`bootstrap-servers` 收敛宿主机内核参数与容器环境；`prechecks` 拦下网口被占 IP、端口 `3306/5672` 冲突或主机名解析异常等低级失误；`pull` 提前把镜像拉到各节点本地以缩短部署耗时；`deploy` 按依赖顺序启动集群、建库注册服务；`post-deploy` 则生成管理员凭证文件 `/etc/kolla/admin-openrc.sh`。

部署过程中如果中途报错，绝大多数根因都在宿主机环境而非 OpenStack 本身——例如外部网口 `bond1` 残余 IP 地址、宿主机自带旧 `mysqld` 占了 `3306` 端口、或者内网仓库限流超时。排障时不需要把整个 `deploy` 从头重跑，加上 `-t nova` 或 `-t mariadb` 这样的 tag 就能只重跑出错的那个阶段。

> [!warning] 注意：幂等不等于无副作用
> 遇到 MariaDB 或 RabbitMQ 等有状态集群引导失败时，绝对不要盲目连续重跑 `deploy`。如果上一次引导在 `/var/lib/mysql` 或 Mnesia 数据目录里留下了半初始化残留，机械重试反而可能把不一致状态固化下来，正确做法是先看容器日志区分「环境连通性问题」还是「半初始化残留」，清理确认后再重跑。

等 `deploy` 跑绿后，环境还不能直接交付业务，必须先跑一遍端到端冒烟测试：加载 `admin-openrc.sh` 后，依次核对 `openstack catalog list`、`compute service list`、`network agent list`，并完整跑通「上传镜像 → 建网络子网 → 拉起虚机 → 绑浮动 IP SSH 登录 → 建卷挂载」五步闭环（可借助自带的 `init-runonce` 脚本准备基础资源）。

更重要的是，要在集群还「干净且空白」的第一天测出并归档两份出厂基线：一份是性能基线（冷热缓存开机耗时、标准镜像上传速度、Ceph 卷的 `fio` 读写 IOPS 与网络吞吐，均跑三轮取中位数并写清测试条件），另一份是健康基线（各服务容器内存水位、`wsrep_flow_control_paused`、RabbitMQ 正常队列深度）。

同时把部署仓库里的 `globals.yml`、`multinode`、`/etc/kolla/config/` 以及环境差异文件（通过 `-e @prod.yml` 分离开发、预发与生产差异）连同当天的内核与镜像标签清单全部放进 Git 版本库——因为只有在「配置即文档」的前提下，未来所有的变更差异和性能退化才有据可查。

## 为什么「改了配置却没生效」：变更路径断裂点与现场核验方法

集群顺利投产之后，我们很快就会撞上日常运维里最常见、也最令人抓狂的一类怪事：工程师明明在部署仓库里改了一行参数、也敲完了变更命令，结果业务行为却纹丝不动；或者更糟，同样的 API 请求打进来，有时按新参数走，有时又退回旧行为。

要彻底摆脱「盲目反复改配置」的坏习惯，你只需要在心里建立一条非常朴素的模型：**任何一种部署方式下的配置变更，都必须完整走过「修改 → 下发 → 生效」三个环节，只要其中任何一环断开，表象都是『改了但没效果』。**

在声明式容器化部署（如 Kolla-Ansible）下，这三个环节实际上被拉长成了五跳：改声明/覆盖文件 → Ansible 计算差异 → 渲染并同步到全部目标节点的宿主机 `/etc/kolla/<service>/` → 容器读取并复制入内部 `/etc/<service>/` → 进程通过重载或重启真正把新值读进内存。

一旦路径变长，常见的断裂点就非常清晰地收敛为四类：

第一类是改错了覆盖层。就像图 3 展示的那样，你在 `/etc/kolla/config/nova.conf` 里改了参数，却忘了某台节点上还躺着一份优先级更高的 `/etc/kolla/config/nova/cmp01/nova-compute.conf` 同名配置项，下发完之后低优先级改动被当场覆盖掉。

第二类是下发未覆盖全部节点。比如执行命令时误加了 `--limit`，或者其中一台控制节点当时正好网络抖动被 Ansible 标为 `unreachable` 跳过——部分节点拿到新配置，部分节点还是旧文件，直接制造出「同一接口随机表现不一」的幽灵症状。

第三类是生效方式不彻底（重载 vs 重启）。在传统服务或部分中间件里，热重载（reload）只能刷新少数参数，像线程池大小、监听端口、数据库连接池上限等启动期读取的参数必须重启进程甚至重建容器才会生效；如果容器本身没有被重建，宿主机上的新文件写得再漂亮，内存里的老进程依然我行我素。

第四类是生效后被其他自动化覆盖。这是「手工改容器 / 改 `/etc/kolla/`」和声明式工具混用时最经典的反模式——有人凌晨排障时图快直接 `docker exec` 改了容器里的 `/etc/nova/nova.conf` 并重启服务，当时故障确实好了，但两周后一次无关的 `reconfigure` 跑完，Kolla 严格按照 Git 仓库里的旧声明把那行手工修复无声无息地覆盖了回去，旧故障死灰复燃。

遇到「改了没生效」的现场，最忌讳的就是凭感觉再改一遍声明然后硬跑。你应该按从上到下的顺序执行一组只读核验命令，一次性把断点定位到具体那一跳：

```bash
# 1. 预演差异计算：先看声明层有没有识别出变更（不实际改动节点）
$ kolla-ansible -i multinode -t nova reconfigure --check --diff

# 2. 跨全节点核对宿主机实际配置文件的一致性（MD5 必须全量相同）
$ ansible control -i multinode -m shell \
  -a "md5sum /etc/kolla/nova-api/nova.conf && grep -n ram_allocation_ratio /etc/kolla/nova-api/nova.conf"

# 3. 核对宿主机文件修改时间与容器启动时间（核心生效判据）
$ stat -c '%y %n' /etc/kolla/nova-api/nova.conf
2026-12-16 14:15:02.412000000 +0800 /etc/kolla/nova-api/nova.conf
$ docker inspect -f '{{.State.StartedAt}}' nova_api
2026-12-10T02:11:45.102938471Z

# 4. 深入核对容器内进程真正读到的文件（验证 COPY_ALWAYS 是否同步）
$ docker exec nova_api grep -n ram_allocation_ratio /etc/nova/nova.conf
```

盯住上面第 3 步的两行输出，几乎所有「生效环节断裂」都能在一秒之内现形：宿主机配置文件的修改时间（`mtime`）是 `2026-12-16 14:15`，而 `nova_api` 容器的启动时间（`StartedAt`）却停留在 `2026-12-10`。

**对于需要重启或重建容器才能读取的配置项，只要容器或进程的启动时间早于配置文件的修改时间，就铁证说明新配置还没有被读进内存。**

当然，这里也要交代清楚这个判据的适用边界：如果某项配置支持热重载（`SIGHUP` 或管理接口动态下发），重载动作并不会改变进程的 `StartedAt` 时间戳，这时就必须额外去查服务日志里的重载记录或工具执行日志，把两个判据结合起来判断。

同时也要警惕工具自身的盲区——如果第 1 步 `--check --diff` 报告「无差异」，但你手动核对节点文件发现和仓库里明明不一致，说明工具依赖的事实采集或缓存状态出了偏差，切忌迷信工具的绿色输出。

为了把这类「无声断链」挡在变更发生之前，任何一次面向生产控制面或计算面的配置变更，都应该固化为一条清晰的六步流程和四个分离角色。

四个角色分别是：提出者（写明动机和影响范围）、执行者（按清单操作）、验证者（使用独立核验命令确认结果，避免「执行者自己验证」的心理盲区）以及决策者（手里握着继续推进还是立即回滚的拍板权）；哪怕小团队人数有限必须兼任，在流程动作上也必须把「执行」和「独立验证」拆开。

而六步操作顺序则是：先备份（保存改动前 `/etc/kolla/` 快照并确认可恢复） → 单点试点（利用 `/etc/kolla/config/<service>/<host>/` 或 `--limit` 先改 1 台） → 验证（核对 `md5sum`、`StartedAt` 与业务功能） → 分批扩面 → 设定明确时长的观察期（期间不删旧配置） → 确认稳定后归档清理。

还记得我们在前文提过的控制面依赖吗？只要变更触碰到 MariaDB、RabbitMQ 或 Keystone，本质上就是在修改全平台控制面的共享地基，变更期间必须冻结其他并行变更并暂停大规模业务批量操作，否则两条并行的变更叠加起来，连事后定位归因都无从下手。

## SLURP 滚动升级与回滚可行性边界：为什么升级常常「回不去」

日常调参只要守住覆盖分层和六步验证，绝大多数都能全身而退；真正让云平台运维团队彻夜难眠的，是跨版本的大升级——毕竟我们经常听到类似的叹息：「升级前明明以为切回旧镜像标签就行，结果半夜出 Bug 想回滚，才发现根本回不去。」

要讲透为什么升级「回不去」，我们先看清 OpenStack 官方的现代升级节拍。

OpenStack 依然保持着半年发布一个大版本的节奏（每年春季与秋季），从 `2023.1`（Antelope）起，社区正式推行了 SLURP（Skip Level Upgrade Release Process，跨级升级）机制：每年两次发布里，只有一次被标为 SLURP 版本（例如 `2023.1` Antelope、`2024.1` Caracal、`2025.1` Epoxy），相邻的两个 SLURP 版本之间允许直接跨级升级，跳过中间的非 SLURP 版本（如 `2023.2` Bobcat、`2024.2` Dalmatian）；反之，如果你停留在非 SLURP 版本上，就只能先逐版升到相邻的 SLURP 版本。

这对生产运维是一个极大的利好：你可以直接把升级日历锚定在「每年一次 SLURP 升级」，让升级从一场心惊胆战的偶发战役，变成日历上有据可查的例行工程。

无论小版本滚动更新还是跨 SLURP 升级，一次靠谱的升级工程都必须严格分成三个阶段，且顺序绝不能倒置。

第一阶段是准备阶段（最容易为了赶时间而被压缩，但恰恰最决定生死）。你必须逐条核对目标版本的 Release Notes（废弃参数、默认值变化与外部依赖版本兼容性，比如 Docker/内核/Ceph 客户端兼容矩阵），在同构的预发环境里实测一遍完整升级与回滚的真实耗时（估算维护窗口绝不能拍脑袋套理论时间），提前备份 MariaDB 全库与 `/etc/kolla/` 并在独立环境里验证备份确实可恢复，同时确认机房里没有其他并行变更。

第二阶段是执行阶段，核心是按照依赖关系滚动推进，并在每一步之间设置明确的「回滚点检查」。我把 Kolla-Ansible 典型的控制面与计算面滚动升级顺序及不可逆节点画在了图 4 里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    P1["准备与备份验证<br/>prechecks + mysqldump/xtrabackup<br/>（可随时取消，风险极低）"] --> P2["1. pull 目标版本镜像<br/>（不重启服务，无业务影响）"]
    P2 --> P3["2. 升级基础设施层<br/>MariaDB / RabbitMQ / Memcached<br/>（关注版本兼容与 Quorum）"]
    P3 --> P4["3. 服务 Expand 与滚动升级<br/>Keystone -> Placement -> Glance<br/>-> Nova -> Neutron -> Cinder"]
    P4 --> P5["4. DB Contract 清理旧表结构<br/>与数据格式不可逆转换"]
    P5 --> P6["5. 逐台滚动 nova-compute<br/>配合实例热迁移（迁移一批升一批）"]

    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef danger fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class P1,P2 safe
    class P3,P4,P6 warn
    class P5 danger
```

图 4 OpenStack 滚动升级的依赖顺序与不可逆边界分布

从上图中不难看出，整个升级链条里真正最凶险的红线，并不是「拉取新镜像」，也不是「逐台重启 `nova-compute`」（配合我们在 [[云原生/OpenStack/05 实例生命周期与迁移实战|实例生命周期与迁移实战]] 里讲过的热迁移排空，计算节点可以做到业务几乎无感），而是数据库 Schema 迁移与不可逆数据格式转换。

为了理解这一点，我们必须拆开 OpenStack 各核心服务（以 Nova、Keystone、Neutron 为代表）在滚动升级时采用的 Expand / Migrate / Contract 三阶段数据库迁移模式——这也是为什么很多人误以为「容器镜像换标签就能无损回滚」，结果却在回滚瞬间把整座云平台打瘫的根本原因。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["旧版本服务 :2023.1 运行中<br/>读写旧 Schema（如旧字段 old_col）"] --> EXP["阶段 A：Expand（扩展表结构）<br/>新增 new_col，保留 old_col<br/>新旧版本代码可短暂共存"]
    EXP --> ROLL["阶段 B：滚动切换镜像到 :2024.1<br/>并执行 online_data_migrations<br/>开始把业务状态按新格式写入 new_col"]
    ROLL --> DEC{"此时发现严重 Bug<br/>决定回滚到 :2023.1"}
    DEC -->|"仅切回镜像标签（声明回滚）"| FAIL["失败风险：旧代码不认识新写入数据格式<br/>甚至因缺少必填状态而崩溃或丢更新"]
    ROLL --> CON["阶段 C：Contract（收缩旧结构）<br/>删除 old_col 与历史兼容约束"]
    CON --> NOGO["彻底跨越不可逆点（Point of No Return）<br/>除非全库回档至升级前备份，否则旧镜像无法启动"]

    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class START,EXP ok
    class ROLL,DEC mid
    class FAIL,CON,NOGO bad
```

图 5 数据库 Expand / Migrate / Contract 升级阶段与「声明回滚 ≠ 事实回滚」分岔

如上图所示，这正是我在本篇最想替你钉进脑海里的一个核心判断：**在声明式容器化部署里，「把镜像标签和 `globals.yml` 改回上一版本」仅仅是声明回滚，它绝不等同于已经发生过的数据库结构和数据格式的事实回滚。**

具体来说，只要服务已经跑过 `db sync` 的 `Contract` 阶段删掉了旧字段，或者 `online_data_migrations` 已经把存量对象改写成了只有新版本才认得懂的序列化格式，就算你一秒钟把所有容器切回 `:2023.1` 的镜像标签，旧版本服务一启动连不上旧表结构依然会直接抛异常崩溃。

甚至还有更隐蔽的一种情况：就算表结构本身只走完了 `Expand` 阶段，但如果升级窗口开放期间业务侧已经用新版本服务创建了一批新虚拟机、挂载了新卷，此刻你决定「回档升级前的 MariaDB 备份」，那升级之后这段时间里新增的真实虚拟机和卷在物理节点上依然跑着，数据库里却人间蒸发了，立刻造成比故障本身更严重的「全网账实撕裂」。

为了让你真切体会这套「无损滚动升级」是怎么在生产库和消息队列里同时跑通的，我们把最关键的两大底层机制——在线 Schema 迁移（`expand -> migrate -> contract`）与 RPC 版本固定契约（`upgrade_levels`）——逐一拆开来看。

先看数据库在线 Schema 迁移。以 Nova 为例，在早期版本里升级只能先停掉全部 `nova-api` 和 `nova-compute` 再跑一次大一统的 `db sync`，整座云平台必须硬生生停机。为了实现控制面不断服滚动升级，OpenStack 后来把一次表结构变更硬拆成了三步，并且每一步都必须遵守「双版本共存兼容」的铁律。

举个最直观的字段改造例子：假设新版 Nova 需要把原来存放在 `instances.old_meta` 的数据拆迁成结构更规范的新列 `instances.new_meta`。在阶段 A（`expand`）执行时，迁移脚本只能做「加法」——例如执行 `ALTER TABLE instances ADD COLUMN new_meta TEXT NULL;`——新加的列必须允许 `NULL` 或带安全默认值，而且严禁删改旧列；此时老版本代码继续读写 `old_meta`（直接忽略未知的 `new_meta`），而滚动上来的新版本代码则开启双写与兼容双读（读时优先看 `new_meta`，为空则回退读 `old_meta`）。在阶段 B（`migrate`）执行时，运维通过官方命令分批回填历史存量行：

```bash
# 1. 升级前运行官方预检工具，提前拦截不兼容的旧数据或废弃配置
$ docker exec nova_api nova-status upgrade check

# 2. Expand 阶段：仅做向后兼容的新增表/新增列（api_db 与 cell db 分步执行）
$ docker exec nova_api nova-manage api_db sync
$ docker exec nova_api nova-manage db sync

# 3. Migrate 阶段：分批在线迁移存量行，每批限定 1000 行避免长事务锁表
$ docker exec nova_api nova-manage db online_data_migrations --max-count 1000
```

读懂这三条命令里最关键的一处生产细节：`--max-count 1000` 可不是随手写的示例参数。别忘了我们底层运行的是 MariaDB Galera 同步多主集群，在 Galera 里，一次未加限制的 `UPDATE instances SET ...` 全表回填会直接撞上默认的事务写入集上限（`wsrep_max_ws_rows = 131072`、`wsrep_max_ws_size = 2 GB`）报错回滚，或者长时间占用行锁把全集群 API 拖死；同样地，到了阶段 C（`contract`）执行 `ALTER TABLE instances DROP COLUMN old_meta;` 这类 DDL 操作时，Galera 默认使用 TOI（Total Order Isolation，全序隔离）模式，会在全部三个控制节点上同步抢占元数据锁并阻塞并发读写，因此 `contract` 不仅往往被社区推迟到下一个大版本才真正执行，而且在大表场景下必须挑业务绝对低峰期执行并事先在预发库实测锁表耗时。只有当 `online_data_migrations` 连续运行输出 `Remaining: 0`、且所有旧服务都已经退场之后，才允许跨过 `contract` 这条不可逆红线。

再看跨大版本滚动升级期间同样致命的第二个契约：`upgrade_levels` 固定 RPC 消息版本。

设想这样一个必然出现的中间态：你已经把控制节点上的 `nova-api`、`nova-scheduler` 和 `nova-conductor` 升级到了新版本 `2024.1`，但计算节点池里有 `200` 台 `nova-compute`，为了保证线上虚拟机无损热迁移，你只能每晚升级 `20` 台，这意味着在长达十天的混跑窗口里，`2024.1` 的控制面必须持续通过 RabbitMQ 与 `2023.1` 的老 `nova-compute` 互发 RPC 消息和传递序列化对象（基于 `oslo.versionedobjects`）。

如果此时不加任何版本约束，新版 `nova-api` 会按自己的最新协议发出 RPC API `6.x` 请求和 `Instance 2.8` 对象载荷，老版 `nova-compute` 一反序列化立刻抛出 `UnsupportedVersion` 或 `IncompatibleObjectVersion` 异常，整批计算节点瞬间失联，新建虚机和挂卷请求全部报错。

OpenStack 解决这个混跑难题的办法，是在 `/etc/kolla/config/nova.conf` 中显式锁定 `[upgrade_levels]`：

```ini
# /etc/kolla/config/nova.conf（升级混跑期间固定 RPC 版本）
[upgrade_levels]
compute = auto
```

别小看这短短两行配置，`compute = auto` 并不是放任版本自由漂移，而是让控制面在发消息前先查询数据库 `services` 表里所有 `nova-compute` 节点的最低版本号，自动把发往计算节点的 RPC 协议和对象结构钉死在这个最低老版本上；而作为整个 Nova 架构里「数据库代理兼翻译官」的 `nova-conductor`，会在中间执行 `object_backport_versions` 动作，把新版 `Instance` 对象按字段契约降级翻译成老 `nova-compute` 听得懂的旧格式再扔进消息队列。

基于这个机制，跨大版本滚动升级就多了一条铁打的顺序与回滚红线：第一步，先确保控制面配好 `upgrade_levels` 并跑通 `nova-status upgrade check`，再严格按 `Keystone -> Placement -> Glance -> Cinder -> Neutron -> Nova` 的依赖顺序滚动升级控制面组件；第二步，逐批排空并升级所有 `nova-compute` 节点（在此期间只要未解除固定、未执行 `contract`，你依然可以安全地把某台有问题的新 `nova-compute` 退回旧镜像标签）；第三步，在数据库里核对 `SELECT min(version) FROM nova.services WHERE binary='nova-compute' AND deleted=0;` 确认全量计算节点都已经齐步升到目标版本、且 `online_data_migrations` 归零后，再移除旧版本固定并重启控制面解锁新特性。一旦解除 `upgrade_levels` 固定并且开始在控制面发出新版本专属 RPC 载荷，或者执行了 `contract` 删除旧表列，就彻底跨过了跨版本回滚红线——再想把个别节点退回旧镜像，必然撞上序列化不兼容崩溃。此外还要记住，即便启用了 SLURP 节拍，`upgrade_levels` 最多也只兜住相邻支持版本的混跑契约，绝不支持跳过官方允许范围把相差两三代的计算节点混插在同一套控制面里。

其实不只是 Nova，Neutron 和 Cinder 各自也有完全对等的升级护栏：Neutron 的 `neutron-db-manage` 同样把表结构拆成 `--expand` 和 `--contract` 两段执行，升级期间绝不能混用跳过版本的 ML2 驱动；Cinder 则依赖自己的 `[upgrade_levels]` 和 `cinder-manage db online_data_migrations` 来过渡卷状态对象。在生产环境真正敲下 `kolla-ansible -i multinode upgrade` 之前，你最好先把五份「升级前现场指纹」导出一份纯文本归档：包括当前 `nova-manage db version`、`neutron-db-manage current`、`cinder-manage db version` 三个数据库修订号，全量 `openstack compute service list` 版本分布，以及每个核心容器当前的镜像 digest。

这样一来，无论升级途中是在 `pull`、基础层还是某个具体服务上停下来，你都能第一时间判断自己到底跨过了哪些不可逆关卡。尤其要注意 `kolla-ansible upgrade` 本身并不是无差别一把梭——对 RabbitMQ 与 MariaDB 这类有状态底座，必须提前核查官方跨版本升级路径（例如 MariaDB 绝不能在一个窗口里跨两个主版本直跳，RabbitMQ 升级前必须先开启并验证目标小版本要求的 `feature_flags`，确保 Quorum 队列元数据格式一致）；而在执行业务服务层升级时，善用 `--tags keystone`、`--tags placement`、`--tags nova` 按服务分批推进并逐层做只读冒烟，远比一次性全量跑完更容易把问题锁死在单个服务边界内。

正因如此，在任何一份能落地的升级方案里，你都应该按图 5 的边界把不同变更类别的回滚可行性清清楚楚地列成一张决策表，而不是含糊地写一句「出问题就回滚」。

| 变更或升级阶段 | 可否直接切回旧版本 | 核心前置条件 | 最容易踩的坑 | 推荐处置原则 |
| :--- | :--- | :--- | :--- | :--- |
| 纯配置参数修改 | 可以 | 保留改动前 `/etc/kolla/` 快照 | 仅重载未重启，误以为已回滚 | 改回覆盖文件并重建容器，核验 `StartedAt` |
| 同大版本小镜像补丁 | 通常可以 | 旧镜像标签未从节点或仓库清理 | 过早清理旧镜像导致拉取失败 | 观察期结束前严禁删除旧标签镜像 |
| 基础设施滚动升级（MariaDB/MQ） | 有条件 | 未触发磁盘存储格式升级或 Raft/Galera 协议切换 | 节点间版本混跑过久触发兼容性报错 | 按官方支持路径逐节点核验集群健康再推进 |
| DB `Expand`（仅增表/增列） | 有条件 | 尚未执行破坏性数据迁移，且验证旧版兼容新列 | 忽视运行期间新服务产生的写入语义变化 | 在该阶段设定强制中止评估点，尽快决定 |
| DB `Contract` 与数据格式转换 | 不可直接回滚 | 升级前完成已验证可恢复的全库备份 | 把「备份文件存在」当成「备份可恢复」 | 跨越前双人确认；一旦失败优先向前修复或评估全库回档窗口 |
| 实测回滚耗时 > 剩余窗口 | 业务上不可行 | 预发环境必须实测升级与回滚总时长 | 技术上能回滚，但回滚完天都亮了业务超 SLA | 窗口预留充足余量，超时无进展立刻按既定决策线触发 |

这张表其实点破了运维设计里最容易被忽略的两个判据：

第一个判据是「备份有效的唯一标准是可恢复，而不是文件存在」。一个从来没有在测试库里实际导入启动验证过的 `mysqldump` 或 `xtrabackup` 文件，可能早已因为锁表超时、权限遗漏或磁盘截断而损坏，把它写进升级回滚预案只是在制造虚假的安全感（备份恢复演练的 RPO/RTO 方法论还可以对照 [[SRE/CVM集群可靠性工程/07 备份恢复演练——RPO、RTO、数据校验与应用可用性|备份恢复演练篇]]）。在真实 Kolla-Ansible 集群里，全库热备通常优先用 `mariabackup` / `xtrabackup`（对 InnoDB 物理页做无锁快照并记录 `xtrabackup_binlog_info` 与 Galera `grastate.dat`），而逻辑备份则配合 `--single-transaction --routines --triggers` 按库导出；恢复演练时不仅要确认 `innobackupex --prepare` 返回成功，还要在隔离实例上真正拉起 MariaDB 核对 `nova.instances`、`cinder.volumes`、`neutron.ports` 三张核心表的行数与抽样查询，并记录完整恢复耗时作为回滚窗口的硬输入。

第二个判据是**「能回滚不等于来得及回滚」**。假设你申请了凌晨 `2` 点到 `5` 点的 `3` 小时升级窗口，升到 `4` 点发现严重异常决定回滚，却突然意识到回档几百 GB 的 MariaDB 并校验重建全量容器至少需要 `2` 小时——到这一刻，回滚在业务 SLA 层面其实已经失败了。因此，真正的回滚决策时限（Go / No-Go Deadline）必须倒推出来：窗口结束时间减去「实测回滚耗时加安全余量」。

此外，当升级流程确实全部跑完之后，绝不能立刻宣布收工去睡觉。第三阶段「验证阶段」最容易被省略掉的并不是「打开 Horizon 看一眼能不能登录」，而是跨全节点的版本与配置一致性验证——逐台核对所有控制节点与计算节点上的镜像标签、运行状态、容器重启计数、Placement 对账结果，以及 `admin-openrc` 冒烟闭环，并在整个观察期内（通常数天到一周）同时保留旧镜像标签和升级前全库备份。

至于升级后怎么持续确认系统没有引入隐蔽的性能退化或静默掉线——比如某台升级后的 `nova-scheduler` 看似进程 `up`，实则 RabbitMQ 消费者连接已经断掉——这就必须无缝交给下一篇文章的主角：监控告警、自动化巡检与全链路故障诊断体系了。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack 从脚本部署走向 Kolla-Ansible 容器化部署的演进逻辑、标准生产高可用拓扑设计、多级配置覆盖分层治理，以及现场配置变更与 SLURP 滚动升级里的回滚边界。

回望全篇的主线，我们首先通过 DevStack、Packstack、TripleO 到 Kolla-Ansible 与 OSA 的对照，看清了部署工具竞争的核心从来不是安装速度，而是「依赖隔离、可重复性与可控的升级成本曲线」；接着在敲命令之前画清了三节点法定人数控制面、四张分离网络平面、Ceph 独立部署边界以及 `/etc/kolla/config/` 四级配置覆盖机制；随后我们沿着「修改 → 下发 → 生效」三个环节，拆解了四类配置失效断点和基于 `md5sum`、`stat`、`docker inspect` 的只读核验判据；最后依托 OpenStack SLURP 节拍与数据库 `Expand / Migrate / Contract` 三阶段模型，彻底划清了「声明回滚」与「事实回滚」的硬边界。

请记住这一条贯穿全文的工程常识：容器化部署把安装和代码切换变得轻巧，但它既不会消灭变更路径变长带来的断点，也不会让不可逆的数据格式转换自动消失。把架构图画在前面、把覆盖文件放进 Git、把验证与备份演练前置到动手之前，你的每一次深夜变更才会从赌运气变成可控的工程动作。而在下一篇文章中，我们将迈入 OpenStack 运维的最后一块高地——系统拆解 Prometheus 与 VictoriaMetrics 关键指标体系、六类线上典型卡死故障的推理排查过程，以及如何用 OpenStackSDK 编写可重跑的自动化巡检脚本。

## 参考资料

1. OpenStack Official Documentation, *Kolla-Ansible User Guide & Quick Start*: https://docs.openstack.org/kolla-ansible/latest/
2. OpenStack Official Documentation, *Kolla-Ansible Configuration Overrides (`merge_configs`)*: https://docs.openstack.org/kolla-ansible/latest/admin/advanced-configuration.html
3. OpenStack Official Documentation, *Kolla-Ansible Operating & Upgrading Kolla*: https://docs.openstack.org/kolla-ansible/latest/user/operating-kolla.html
4. OpenStack Governance, *SLURP (Skip Level Upgrade Release Process) Cadence*: https://releases.openstack.org/
5. OpenStack Official Documentation, *Nova Upgrade Guide (Expand/Contract Database Migrations)*: https://docs.openstack.org/nova/latest/admin/upgrades.html
6. OpenStack-Ansible Official Documentation: https://docs.openstack.org/openstack-ansible/latest/
7. Ceph Official Documentation, *cephadm Deployment Guide*: https://docs.ceph.com/en/latest/cephadm/
