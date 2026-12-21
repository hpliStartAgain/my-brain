---
title: "09 Glance 镜像服务——镜像流水线与制作实战"
date: 2026-12-16
tags: [OpenStack, 虚拟化, 存储引擎, 安全, 运维]
keywords: [Glance, 镜像服务, glance_store, qcow2, raw, metadefs, cloud-init, libguestfs, virt-sysprep, NoCloud]
aliases: [Glance镜像服务, 云镜像制作流水线]
---

# 09 Glance 镜像服务——镜像流水线与制作实战

**摘要：**

上一篇文章我们看清了虚拟机数据盘如何通过 Cinder 和 Ceph RBD 实现独立持久化，但虚拟机从零拉起时使用的第一份「出厂底盘」究竟由谁保管、又该怎么制造，就是今天要彻底解决的问题。很多线上故障看似出在 Nova 或 Neutron——比如开机慢达几分钟、SSH 密钥注不进去、磁盘退化为慢速 IDE——最终翻到底层往往都指向镜像本身。本文先厘清 Glance「只做仓储登记契约、不管镜像制作」的边界及其在 Queens 移除 `glance-registry` 后的统一架构，纠正 Glance v2 使用次版本发现而非 Nova 微版本请求头的细节；随后对比 `file`、Ceph RBD、Swift 与 S3 后端选型，拆解上传状态机、`raw` 与 `qcow2` 的 `backing file` 陷阱，剖析 `properties`、`metadefs` 如何驱动 `ImagePropertiesFilter` 调度；接着给出从官方基线、`libguestfs` 离线定制、`virt-sysprep` 去个性化到 `NoCloud` 本地闭环的完整流水线；最后深入 `cloud-init` 四阶段与三大经典故障、Nova `_base` 缓存预热、Barbican 签名信任链及全链路故障速查。

## 为什么镜像服务单独成章：出厂契约、登记处边界与 glance-api 一体化

今天我和你分享的主题是：OpenStack 镜像服务 Glance 的架构机制、镜像存储与格式边界，以及一套能够落进 CI 流水线的云镜像制作与 `cloud-init` 排障实战。

在 [[云原生/OpenStack/08 Cinder 块存储——卷生命周期与 Ceph RBD 后端|08 Cinder 块存储]] 里，我们已经讲到 Nova 和 Cinder 在批量创建系统盘时，都需要先去 Glance 里取一份基础镜像；很多刚接触 OpenStack 的工程师容易产生一个错觉，觉得 Glance 不就是「传几个磁盘文件存起来」的轻量级文件服务器吗，真的值得单独拿一整篇文章来深剖吗？

我们先来看值班室里非常常见的三张报障工单：第一张投诉「新开的虚机光开机进系统就要五分钟」；第二张投诉「机器状态明明是 `ACTIVE`，但 SSH 连不上、主机名还是旧的、注入的密码也没生效」；第三张投诉「同样的 CPU 和内存规格，新镜像跑出来的磁盘 IO 只有老镜像的三分之一」。

面对这三张单子，新手的第一反应往往是在 Nova、Neutron 和宿主机负载里一通猛查，结果折腾了半天，最终揪出来的真凶全都躺在同一个地方——镜像本身：开机慢是因为没有限定 `cloud-init` 数据源白名单导致超时干等，连不上是因为 `cloud-init` 渲染器版本错配或者 `sshd` 禁掉了认证，IO 差是因为少了 `virtio` 驱动或元数据属性让 libvirt 退化成了古老的 IDE 模拟控制器。

更麻烦的地方在于镜像问题的归因路径天然很长。镜像缺陷在上传入库的那一秒完全不报错，要一直等到某个租户用它拉起虚拟机之后才会爆发；而且它作为所有派生实例的共同祖先，一份粗糙镜像里的瑕疵会被精准复制给成千上万台后代机器。

你可以把云镜像想象成现代连锁餐饮里的预制菜：顾客（租户）拿到手只需要点火加热（开机启动），但加热快不快、口味稳不稳定，全看中央厨房里的配方与品控；**Glance 在整套体系里的真实定位，其实只是那座冷链仓储和出入库登记处，它绝不负责「做菜」。**

你没办法调用任何一条 Glance API 去「生成」一份 Ubuntu 或 Rocky Linux 镜像，镜像制作（装包、配驱动、打补丁、去个性化清理）全部发生在 Glance 视野之外的工具链（Packer、KVM、`libguestfs`）里，成品验收合格后再「入库」交给 Glance 登记。

既然功能边界如此克制，Glance 为什么依然稳居 OpenStack 最核心的基础服务之一呢？答案在于两个字——契约。在分布式系统里，只要一份资产会被 Nova、Cinder、Ironic 等多个消费方同时读取，如果缺少唯一的事实来源（Single Source of Truth），每个节点很快就会各自留存一份互相冲突的副本；Glance 的真正价值就是替整朵云守住这份入库契约，明确登记「谁上传的、什么格式、最小需要多大磁盘和内存、带不带 `qemu-guest-agent`、允许哪个项目使用」。

回看历史，Glance 的独立时间甚至比 Neutron 和 Cinder 都要早：2010 年刚开源时镜像功能短暂寄居在 Nova 内部，到 2011 年初的 Bexar 版本就率先独立出来。更有意思的是它后来经历过一次少见的「分久必合」：早期 Glance 拆成了 `glance-api`（对外接请求）和 `glance-registry`（专门读写数据库元数据）两个进程，设计者原本希望把数据库层深藏进内网实现安全隔离与独立扩容，但线上几乎所有集群都是把两个进程部署在同一台控制节点上同生共死，拆分的收益从未兑现反而徒增运维成本；于是社区在 Pike 版本（2017 年）弃用并在 Queens 版本（2018 年）彻底移除了 `glance-registry`，回收成了今天的单一 `glance-api` 架构。

这里还要顺手纠正一个老资料里很容易写错的 API 细节：很多文章习惯类比 Nova 和 Cinder，声称 Glance 也靠请求头 `OpenStack-image-api-version` 做微版本（microversion）协商；**其实 Glance v2 并没有采用 Nova 那套微版本请求头机制，而是通过 `/versions` 端点暴露向后兼容的次版本（例如 `v2.0` 一路演进到 `v2.16+`）进行能力发现。**判断你的集群能不能用某个新镜像特性（比如多后端导入插件），应该去查 `/versions` 返回的次版本列表与服务端配置开关，而不是猜 OpenStack 的发行代号。

我们把今天这套一体化后的 Glance 架构画成一张数据面与控制面分离的示意图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CLIENT["租户 / Nova / Cinder / Ironic"] -->|"REST API v2"| API["glance-api (可多实例水平扩展)<br/>内部集成 glance_store 驱动层"]
    KS["Keystone"] <-->|"Token 鉴权"| API
    API -->|"控制面：元数据 / 状态 / properties"| DB[("MariaDB<br/>images / image_properties / image_members")]
    API -->|"数据面：字节流上传下载"| STORES
    subgraph STORES["glance_store 多后端存储（支持 --store 指定）"]
        F["file<br/>本地 / NFS 共享目录"]
        R["Ceph RBD<br/>images 池 (可直克隆)"]
        SW["Swift<br/>对象存储"]
        S3["S3 兼容存储<br/>外部对象网关"]
    end

    classDef api fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class API api
    class KS,DB ctrl
    class F,R,SW,S3 store
```

图 1 移除 `glance-registry` 后的统一 `glance-api` 架构与元数据/字节流双路径分离

如上图所示，排障 Glance 时最先要分清的就是图里的两条路径：上面进 MariaDB 的是控制面元数据路径（镜像名称、状态机、属性、成员关系），下面进 `glance_store` 的是动辄数 GB 的数据面字节流路径。看到「镜像列表正常刷出来，但创建虚机或下载镜像时报错卡死」，问题十有八九在数据路径与存储后端；看到「连镜像记录都搜不到」，才需要回头查数据库或权限可见性。

同时别忘了 Glance 的可用性定位：它属于被 Nova、Cinder、Ironic 全线依赖的公共服务，不过跟 Neutron Agent 一样带有「故障延迟暴露」的麻痹性——Glance 短暂宕机时，所有已经运行起来的存量虚拟机完全不受影响，只有新创建实例和从镜像初始化卷才会报错失败，所以监控体系绝对不能等用户报障，必须配置主动上传/下载探针。

## 存储后端、状态机与格式账本：raw 零拷贝、qcow2 陷阱与上传流水线

理解了双路径分离，接下来我们直接切入 Glance 最影响性能与成本的三个决策点：存储后端怎么选、上传状态机怎么流转，以及 `disk_format` 到底藏着哪些坑。

Glance 通过 `glance_store` 库实现了高度可插拔的存储后端，现代版本还支持在同一套集群里同时挂接多个后端并在上传时通过 `--store` 显式指定。我把生产里最常见的四种后端整理在了下面这张横向对比表里。

| 后端类型 | 存储载体形态 | 多实例一致性条件 | 与下游 Nova/Cinder 亲密度 | 典型优势与主要代价 |
| :--- | :--- | :--- | :--- | :--- |
| `file` | 本地目录或共享文件系统 | 单机受限，多副本必须挂 NFS 等共享盘 | 低（每次需经 API 拷贝全量字节） | 部署零依赖、排障简单，但扩展性和单点带宽差 |
| `Ceph RBD` | 分布式块存储 `images` 池 | 天然强一致分布式共享 | 极高（`raw` 格式下支持 COW 分层零拷贝秒级克隆） | 规模化私有云事实标准，前提是具备 Ceph 运维能力 |
| `Swift` | 自建对象存储集群 | 天然多副本最终一致 | 中（需经 HTTP 中转或拉取） | 容量弹性好、适合归档大镜像，需独立运维 Swift 集群 |
| `S3` | 外部 S3 兼容对象网关 | 依赖外部对象存储 | 中低（多一跳网关协议翻译） | 便于复用既有对象设施，特性与一致性略弱于原生后端 |

从上面这张表里不难看出，存储后端选型最核心的杠杆其实叫做「与下游计算/卷服务的亲密度」。用 `file` 后端时，镜像从头到尾都是一次实打实的跨网络全量字节拷贝；而换成 Ceph RBD 后端并配合 `raw` 格式镜像时，「拷贝」直接蜕变成了「引用」——Nova 和 Cinder 可以在 Ceph 内部对着 `images` 池里的母镜像直接创建一层 COW 克隆（详见 [[云原生/OpenStack/08 Cinder 块存储——卷生命周期与 Ceph RBD 后端|08 Cinder 块存储]]），把动辄几分钟的开机拷贝压到了秒级。

当然，为了打通这条 Ceph RBD 零拷贝捷径，我们在 `glance-api.conf` 里通常会看到一个安全与性能之间颇具争议的配置组合：

```ini
# /etc/glance/glance-api.conf（多后端 + Ceph RBD 示例）
[DEFAULT]
enabled_backends = ceph:rbd,file_store:file
show_image_direct_url = true
show_multiple_locations = false

[glance_store]
default_backend = ceph

[ceph]
rbd_store_pool = images
rbd_store_user = glance
rbd_store_ceph_conf = /etc/ceph/ceph.conf
rbd_store_chunk_size = 8
```

请特别留意上面两行布尔值开关：`show_image_direct_url` 和 `show_multiple_locations`。打开 `show_image_direct_url = true` 是为了向受信任的内部服务（Nova/Cinder）暴露 Ceph `rbd://cluster-id/pool/image/snap` 直连定位信息，从而跳过 `glance-api` 中转直接执行分层克隆；但 `show_multiple_locations = true`（允许外部修改或查看多存储路径）在历史上曾引发著名的安全公告 OSSN-0065——一旦直接暴露给不受信任的租户，恶意用户可能借此构造或探测底层存储 URI 甚至绕过配额校验。

我们不妨把「走 HTTP 全量拉取」和「走 Ceph RBD CoW Clone 秒级直连」这两条路径的资源账本直接摊开算一遍。假设一张生产黄金镜像大小 `40 GiB`，如果你没有打通 RBD 直连克隆，每一次并发启动 50 台虚拟机，Nova 都要向 `glance-api` 发起 HTTP 下载，控制节点不仅要先从存储池读出并经 TCP 吐出海量字节（即便计算节点有本地 `_base` 缓存，首次落盘或跨节点并发扩容也极其惨烈），还要在计算节点写入 Ceph `vms` 池时叠加三副本写放大（单份 `40 GiB` 落成 `120 GiB` 物理写入），整批机器光等系统盘准备就需要数分钟乃至十几分钟。

相反，打通 Ceph RBD CoW Clone 之后，Nova 从 Glance 元数据里直接拿到一条形如 `rbd://<fsid>/images/<image-id>/snap` 的 URI，确认自身和 Glance 连在同一个 Ceph 集群后，根本不从 `glance-api` 读半个字节的镜像数据，而是直接调用 Ceph API 对着 `images` 池的只读快照派生一层极轻量的 COW 子克隆进 `vms` 池。此时每台虚拟机的系统盘创建耗时立刻从分钟级坍缩到不足 1 秒，物理存储增量在写入新业务数据前几乎为零。

**不过这条秒级克隆捷径并不是把 `show_image_direct_url = true` 随手一开就能自动生效的，它必须同时满足五道硬性前提。**

第一，Glance 侧启用 `show_image_direct_url = true`（跨区或 Cinder 零拷贝回传场景有时还会开启 `show_multiple_locations = true`）；第二，镜像自身的 `disk_format` 必须是 `raw`（如果是 `qcow2`，即便已经躺在 Ceph `images` 池里，Nova 依然无法直接分层克隆，必须退回全量下载并在计算节点转码）；第三，`glance_store` 写入 RBD 镜像时使用的是 format 2 且包含 layering 特性并成功创建了受保护的 `@snap` 快照；第四，Nova 计算节点 `[libvirt]` 必须配置 `images_type = rbd` 且与 Cinder 共用具备 `images` 池 `rbd-read-only` 权限的 `client.cinder` 用户；第五，Glance、Nova 和 Cinder 必须连接同一个 Ceph `fsid` 集群，跨集群之间不存在零拷贝分层克隆。

同时，在决定是否开启 `show_multiple_locations = true` 时，务必看清 OSSN-0065 背后真正致命的攻击面。开启 `show_image_direct_url` 时 API 只读返回单一 `direct_url`，而开启 `show_multiple_locations` 会额外开放 `locations` 列表的查询甚至写入入口。如果某套环境开了 `show_multiple_locations = true` 却没有用 RBAC `policy.yaml` 把 `get_image_location`、`set_image_location` 和 `delete_image_location` 锁死在 `role:admin` 或内部服务账号手里，恶意租户就可能先建一个空镜像，再调用 `set_image_location` 把它的 `location` 篡改成另一家租户私有镜像或某个 Cinder 卷对应的 `rbd://` URI——紧接着用自己这张假镜像开机，就能越权读走他人敏感数据，甚至删除镜像时诱使 Glance 尝试擦除别人正在使用的底层 RBD 对象。

因此，在真实生产环境里最稳妥的边界实践是：面向租户的公网 API 端点坚决关闭 `show_multiple_locations`（若确需给内部 Nova/Cinder 加速则隔离出独立的 internal `glance-api` 端点或严格收紧 `policy.yaml`），并仅在受控内网放行直连克隆。至于 `rbd_store_chunk_size = 8`（单位 MiB，即 `8 MiB` 块大小），则是 Glance 默认针对大文件顺序读写的经验参数，跟 Cinder 偏随机 IO 的 `4 MiB` 默认分块形成了恰到好处的互补。

说完怎么秒级克隆，紧接着就必须直面这条捷径在镜像淘汰阶段留下的著名暗雷——镜像删除前的 `rbd flatten` 依赖解绑陷阱。

很多运维同学在清理两年前的老旧公共镜像时，都撞见过一条让人措手不及的报错：执行 `openstack image delete <old-image-id>` 后，接口直接拒绝返回 `409 Conflict`，或者 `glance-api.log` 抛出 `rbd snap unprotect failed: image has snapshots or clones` / `Device or resource busy`。原因很简单：因为当年走的是 COW 分层克隆，`vms` 池里几百台正在跑业务的系统盘以及 `volumes` 池里的一大批 Cinder 启动卷，全都在运行时直连引用着这张母镜像的 `@snap` 快照，Ceph 为了防止子卷读到悬空数据块，会死死锁住这张母快照不许删除。

```bash
# 删除旧母镜像失败后，先盘点究竟有哪些活跃子卷/系统盘依赖这张母快照
$ rbd children images/b81c44a0-2f11-4d99-a1b2-998877665544@snap
vms/8d1f4c09-6e2b-4d77-9a10-2b3c4d5e6f70_disk
vms/3f0a12b4-7c8d-4e99-a123-445566778899_disk
volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566

# 确认仅需彻底下架且业务允许 IO 开销后，分批低峰执行拍平解绑（切勿百台并发！）
$ rbd flatten volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566
```

面对 `rbd children` 吐出来的几十上百行子卷清单，正确的工程处置分两种情境。第一种情境是「我只是想阻止新虚机再用这张老镜像，并没有合规要求必须立刻抹掉底层字节」：这时根本没必要冒风险去拍平子卷，直接执行 `openstack image set --deactivate <id>` 或改为 `private` 隐藏即可（部分较新版本的 Glance 与 Ceph 配合还支持把有子依赖的镜像移入 RBD `trash` 延迟队列，等最后一个子卷将来随实例自然消亡后再自动物理回收）。

第二种情境才是「合规销毁或存储池下线，必须物理删除母镜像」：此时你确实需要对列出来的每一块存活子卷执行 `rbd flatten` 把依赖数据拷回子卷自身、斩断对 `@snap` 的引用。但必须算清这笔 IO 与容量账——**`rbd flatten` 是一次实打实的全量对象拷贝操作，而不是轻量级元数据解绑**。假设 50 台虚拟机各自还依赖着母镜像里的 `15 GiB` 共享系统块，如果你写个 `for` 循环同时并发执行 50 个 `rbd flatten`，瞬间就会在 Ceph 池里砸出 `750 GiB` 全量读取和叠加三副本后的 `2.25 TiB` 物理写入风暴，同时物理已用容量也会因为失去 COW 去重红利而一次性暴涨，把线上正常业务的磁盘延迟直接打飞。因此，确需 `flatten` 时务必排入夜间低峰期、每次仅串行推进 1–3 个子卷并实时盯住 `ceph status` 的恢复与业务延迟曲线。

说完配置，再来看多后端并存带来的一个工程便利与现实阻力：你可以把新镜像指向新后端、存量老镜像按计划慢慢迁移，不用搞停机大爆炸切换；但别忘了，迁移真正的难点往往在 Glance 外面——计算节点 `_base` 缓存里的陈旧副本、那些直接绕过 API 去读 NFS 物理目录的遗留备份脚本，全都会在存储搬家时静默失灵。

接下来我们顺着一次镜像上传的时间线，把 Glance 的镜像状态机画成图彻底看牢。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> queued: "创建元数据记录"
    queued --> saving: "直传字节流 (image upload)"
    queued --> uploading: "可互操作导入 (stage)"
    uploading --> importing: "触发 plugin (如 image_conversion)"
    importing --> active: "转换与校验完成"
    saving --> active: "上传完毕且校验通过"
    active --> deactivated: "管理员紧急冻结"
    deactivated --> active: "排查通过后恢复"
    saving --> deleted: "中断失败或主动清理"
    active --> deleted: "逻辑软删除"
    deleted --> pending_delete: "进入待物理回收队列"
    pending_delete --> [*]: "后台 scrubber 物理擦除"
```

图 2 Glance 镜像直传路径与可互操作导入（Interoperable Import）完整状态机

如上图所示，现代 Glance v2 除了经典的 `queued -> saving -> active` 直传路径之外，还支持自 v2.6 起引入的「可互操作镜像导入（Interoperable Image Import）」流程：先上传进暂存区 `uploading`，再交给服务端插件（`importing`）执行格式转换或校验，比如用户在上传 `qcow2` 时由 Glance 的 `image_conversion` 插件自动帮他转成适合 Ceph RBD 克隆的 `raw` 格式，最后才落盘激活为 `active`。

状态机里的三个细节对排障极为有用：`queued` 只是空壳占位，数据库里有行记录但存储里一个字节都没有；`deactivated` 是一把非常好用的线上急救刹车，发现某个公共镜像含高危漏洞时立刻冻结它，阻止任何新虚机继续基于它开机，却完全不破坏已经运行的存量实例或历史审计记录；而一旦上传中途断开导致记录长期卡在 `saving`，官方并没有「断点续传恢复这条记录」的通道，你必须查清后端故障后删掉僵尸记录重新上传，这也决定了镜像发布脚本必须自带失败清理与幂等重试能力。

更进一步，当你面对的是动辄几十 GiB 的 Windows Server、数据库定制镜像或大模型推理基础镜像，并且希望把同一份镜像同时分发进多套存储后端（如 Ceph SSD 池与归档 Swift 池）时，传统的单次直传 `PUT /v2/images/{id}/file` 就会立刻露出短板。只要中间经过的 HAProxy/Nginx 反向代理触发了超时（比如默认的 `proxy_read_timeout 60s`），或者客户机网络闪断了一秒，整条几十 GiB 的长连接就会功亏一篑；更糟糕的是，默认直传会把所有字节同步压进唯一默认后端，既没办法在服务端异步把 `qcow2` 自动转成 `raw`，也没办法灵活指定多后端目标。

为了化解这些痛点，Glance 围绕 Interoperable Image Import 机制补齐了暂存区（`staging`）加异步多后端导入的流水线，核心支持三种导入方法：

- `glance-direct`（客户端两步暂存导入）：客户端先 `POST /v2/images` 建壳，再 `PUT /v2/images/{id}/stage` 把镜像流先传进服务端 `staging` 暂存区（状态置为 `uploading`），最后调 `POST /v2/images/{id}/import` 并传入 `stores` 列表（或 `all_stores: true`），由服务端 Taskflow 后台任务顺序跑完 `image_conversion` 等插件后再异步落入所有目标 `store`。
- `web-download`（服务端主动拉取）：当母镜像已经稳稳躺在内部制品库、HTTP 对象网关或上游发行版仓库时，运维无需先把它拉到自己跳板机再重新上传一遍，只需在 `import` 请求里提交 `uri`，让 `glance-api` 直接从内网高速拉取进 `staging` 并分发到指定后端。
- `copy-image`（已入库镜像跨后端复制）：对已经处于 `active` 状态的存量镜像，可以直接发起异步复制任务把它从 `file_store` 同步拷贝进 `ceph` 池，全程无需重新上传，非常适合多后端平滑迁移阶段。

不过，把 `staging` 与 `web-download` 投入多副本高可用集群时，有两处生产配置的生死暗坑必须提前堵死：

第一处暗坑是 `node_staging_uri` 的多副本一致性。默认配置 `node_staging_uri = file:///tmp/glance/staging` 写在单台控制节点本地磁盘上；如果你在前端负载均衡后面挂了 3 台 `glance-api`，客户端的 `stage` 请求落到了 `ctrl-01`，紧接着的 `import` 请求却被轮询转发到了 `ctrl-02`，`ctrl-02` 去本地 `/tmp` 找暂存文件就会立刻报错 `Staging store not found`。线上要么把 `node_staging_uri` 挂成所有 `glance-api` 共享且留足几十 GiB 容量的 NFS 目录，要么配置 `worker_self_reference_url` 让节点之间通过内部直连转发（或者在 LB 上对导入流程做粘滞路由）。

第二处暗坑则是 `web-download` 的 SSRF（服务端请求伪造）风险。如果不做限制，恶意租户完全可以把 `uri` 写成 `http://169.254.169.254/...` 或内网 MariaDB/Keystone 控制面端口，借 `glance-api` 这台特权节点去探测内网服务；因此必须在 `glance-api.conf` 中显式收紧 `allowed_schemes` 与 `disallowed_addresses`。此外，在多后端并行导入时，你可以随时盯紧镜像记录里自动生成的两个系统隐藏属性 `os_glance_importing_to_stores`（正在写入的后端列表）和 `os_glance_failed_import`（写入失败待重试的后端列表），一眼掌握分发进度。

```ini
# /etc/glance/glance-api.conf（分阶段多后端导入与 SSRF 防护关键片段）
[DEFAULT]
enabled_import_methods = [glance-direct,web-download,copy-image]
node_staging_uri = file:///var/lib/glance/staging

[image_import_opts]
image_import_plugins = [image_conversion]

[image_conversion]
output_format = raw

[import_filtering_opts]
allowed_schemes = [https,http]
disallowed_ports = [22,3306,5672,6379,11211]
disallowed_addresses = [127.0.0.0/8,169.254.0.0/16]
```

看清数据面流式分块链路也很关键：大文件上传时，Glance 配合 HTTP `Transfer-Encoding: chunked` 把几十 GiB 镜像切成小块边收边往后端写——在 Ceph RBD 后端下，每凑满 `rbd_store_chunk_size`（默认 `8 MiB`）就流式刷进对应 RADOS 对象；如果对接的是 Swift 对象存储后端，一旦文件超过 `swift_store_large_object_size`（如 `5120` MiB），`glance_store` 会自动按 `swift_store_large_object_chunk_size`（如 `200` MiB）切分成多个分段并生成清单对象（SLO/DLO），绕开 Swift 单对象 `5 GiB` 上限限制。

与此同时，千万别忘了检查挡在 `glance-api` 前面的 Nginx 或 HAProxy 反向代理配置：如果在 Nginx 上漏配了 `client_max_body_size 0` 和 `proxy_request_buffering off`，Nginx 会傻傻地先把整张 `40 GiB` 镜像全量缓冲写进代理节点自己那块可怜的 `/var/cache/nginx` 根盘里，没传到一半代理机磁盘就先爆满了；关闭请求缓冲、拉长 `proxy_read_timeout` 到 `600s` 以上，才是让分块流真正穿透到 `glance-api` 的正确姿态。

```bash
# 使用可互操作导入把本地 qcow2 暂存，并由服务端自动转为 raw 写入多后端
$ IMG_ID=$(openstack image create "rocky-9.4-base" --disk-format qcow2 --container-format bare -f value -c id)
$ openstack image stage "$IMG_ID" --file rocky-9.4-base.qcow2
$ openstack image import "$IMG_ID" --method glance-direct --stores ceph,swift_archive
$ openstack image show "$IMG_ID" -c status -c properties -f yaml
```

上面这组命令把上传与落库解耦成了清晰的三段式：如果在 `stage` 阶段就断网，镜像停在 `uploading`，删掉重来或覆盖暂存即可，不会污染下游任何存储池；而 `import` 返回后你可以持续轮询 `status` 和 `os_glance_importing_to_stores`，等目标后端全部清空迁移列表且状态变成 `active`，这份镜像才算真正具备向双存储池同时供货的能力。

这里还有两处围绕服务端异步导入与物理回收极易踩空的操作细节。

第一处是 `image_conversion` 插件的临时磁盘空间与稀疏写入陷阱：当服务端把一张压缩后只有 `2 GiB`、但逻辑虚拟大小高达 `100 GiB` 的 `qcow2` 镜像放进 `staging` 自动转为 `raw` 时，`node_staging_uri` 所在的本地磁盘或共享 NFS 必须至少同时容纳下原 `qcow2` 文件和转换后的 `raw` 文件（且需留出富余空间防并发撞车）；同时如果下游是 Ceph RBD 后端，务必确认 `glance_store` 与转换链路保留了稀疏全零检测（`sparse`），避免把整整 `98 GiB` 的空白零块当成真实数据灌进 `images` 池白白烧光物理副本空间。

第二处是暂存文件与 `pending_delete` 物理回收对账：无论是 `glance-direct` 导入中途因后端故障失败留下的孤儿暂存文件，还是逻辑删除后进入 `pending_delete` 等待擦除的历史大镜像，Glance 都依赖后台清理任务 `glance-scrubber`（配合 `scrub_time` 延迟窗口）去真正抹除底层存储对象。如果线上监控发现「Glance 列表里早把几百 GB 的废弃镜像全删光了，但 `images` 池或 NFS 目录已用容量一动不动」，第一反应就应该是去查 `glance-scrubber` 守护进程是否存活以及它的执行日志里是不是卡在了权限或 RBD 子快照依赖报错上。

至于 `copy-image` 跨后端迁移和 `web-download` 远端拉取，命令入口同样统一收敛在 `openstack image import` 之下，运维不需要再手工写「先下载到本地再重传」的脆弱中转脚本：

```bash
# 将已入库但仍在 file_store 的活跃镜像异步复制至 ceph 池（不改变镜像 UUID）
$ openstack image import "$IMG_ID" --method copy-image --stores ceph

# 查验多后端异步写入进度与失败重试记录
$ openstack image show "$IMG_ID" -c status -c properties -f yaml | \
  grep -E "status:|os_glance_importing_to_stores|os_glance_failed_import|stores"
```

留意输出里的 `stores` 与 `os_glance_failed_import` 字段：只要某一个目标后端因为瞬时网络抖动写入失败，镜像本身仍保持 `active` 并继续由既有健康后端对外提供服务，不会牵连现网业务；失败记录会安静地留在 `os_glance_failed_import` 里，等存储恢复后重新触发一次对该后端的 `copy-image` 即可幂等补齐。

最后我们把目光落在两个最容易被初学者混淆的封装字段上：`container_format` 和 `disk_format`。前者描述外层容器包裹，今天绝大多数云环境统一填 `bare`（表示无多余外层容器）；真正直接决定性能与成败的是后者——`disk_format`。

在日常运维里，你接触到的主力格式只有两种：`raw`（没有任何格式头部的裸磁盘镜像，性能最优、天然支持稀疏存储，更是 Ceph RBD 零拷贝分层克隆的硬性前提）和 `qcow2`（QEMU 写时复制格式，支持压缩、内部快照和按需增长，非常节省上传带宽与本地 `file` 缓存空间）；至于 `iso` 只用来挂载引导安装系统，而 `aki/ari/ami` 则是早期兼容 AWS EC2 内核/内存盘分离的遗产格式。

这里有一个高频误区必须直接敲碎：**Glance 里登记的 `disk_format` 并不一定等于虚拟机最终运行时的磁盘格式。**Nova 从 Glance 下载镜像之后，会按计算节点的后端配置（例如 `images_type` 与 `use_cow_images`）自行决定要不要在本地 `_base` 目录做格式转换。因此，最优组合是「Ceph RBD 后端上传 `raw`（或启用导入转换插件），`file` 后端上传压缩后的 `qcow2`」。

而在 `qcow2` 格式身上，还藏着一只曾经坑惨过无数团队的隐形杀手——`backing file`（后端依赖镜像链）。

```bash
# 入库前务必检查 qcow2 是否隐藏了本地路径依赖
$ qemu-img info broken-app.qcow2
image: broken-app.qcow2
file format: qcow2
virtual size: 20 GiB (21474836480 bytes)
disk size: 1.2 GiB
backing file: /var/lib/libvirt/images/base-ubuntu-22.qcow2
```

看到输出末尾那一行刺眼的 `backing file: /var/lib/libvirt/images/base-ubuntu-22.qcow2` 了吗？这种增量派生镜像在制作机本地跑得飞快，可一旦原样上传进 Glance 分发到其他计算节点，那条写死的本地绝对路径根本不存在，虚拟机开机时就会直接黑屏报错「无法打开镜像链」。**无论镜像从哪来，上传 Glance 之前先敲 `qemu-img info` 检查是否有 `backing file`，并通过 `qemu-img convert` 彻底压扁成独立单文件，是镜像入库最不可省的一条铁律。**

## 镜像元数据契约：自由 properties、metadefs 与 Nova 调度联动

讲完字节流存储与格式，接下来我们把视角切到控制面数据库里那张真正的「合同全文」——镜像的元数据（Metadata）。

Glance 镜像的元数据分成两层：第一层是表结构里定死的固定核心字段，比如 `disk_format`、`container_format`、`min_disk`（GiB）、`min_ram`（MiB）和 `checksum`；第二层则是完全开放的自由键值对 `properties`，Nova、Cinder 和 libvirt 都会直接来读取这些「便签」。

我们直接看一份真实生产环境里规范的 Ubuntu 24.04 镜像 `openstack image show -f json` 摘录：

```json
{
  "id": "b81c44a0-2f11-4d99-a1b2-998877665544",
  "name": "ubuntu-24.04-cloudimg-20261201",
  "disk_format": "raw",
  "container_format": "bare",
  "status": "active",
  "visibility": "public",
  "min_disk": 10,
  "min_ram": 1024,
  "properties": {
    "os_type": "linux",
    "os_distro": "ubuntu",
    "os_version": "24.04",
    "hw_disk_bus": "virtio",
    "hw_vif_model": "virtio",
    "hw_qemu_guest_agent": "yes",
    "hw_firmware_type": "uefi",
    "hw_machine_type": "q35",
    "builder_commit": "a7f3c92"
  }
}
```

这份 JSON 里的每一条 `properties` 都对应着下游某个非常具体的行为开关：`hw_qemu_guest_agent: "yes"` 通知 libvirt 在虚拟机里拉起 virtio-serial 通道，否则在线冻结快照与获取实例内 IP 都会失效；`os_type` 告诉 libvirt 该给 Linux 还是 Windows 装配默认时钟和设备控制器（漏标 Windows 镜像很容易蓝屏找不到盘）；`hw_disk_bus` 与 `hw_vif_model` 显式锁定 `virtio` 半虚拟化高性能总线；`hw_firmware_type: "uefi"` 与 `hw_machine_type: "q35"` 则保证了 UEFI 镜像不会误用老旧 BIOS 固件导致无法引导；末尾自定义的 `builder_commit` 则是我们给 CI 流水线留下的版本追溯锚点。

不过，`properties` 的自由开放本身是一把双刃剑：API 层对这些自由键值对几乎没有任何拼写校验。如果你手抖把 `hw_qemu_guest_agent` 敲成了少一个下划线的 `hw_qemu_guestagent`，Glance 会笑呵呵地返回成功，不报任何错误，但 `libvirt` 却永远识别不到它，等业务抱怨「冻结快照不生效」时你往往要绕好几大圈。更隐蔽的是，基于旧镜像快照再派生的子镜像会完整继承源镜像的全部属性，一个拼错的键名可能像遗传基因一样在镜像谱系里潜伏好几代。

为了给这片自由方言立一套词典，社区从 Juno 版本（2014 年）起引入了元数据定义目录 `metadefs`（Metadata Definitions API），用 `namespace -> object -> property` 三级结构把标准属性名、数据类型和合法枚举值整理成可导入导出的 JSON 目录；不过需要校准预期的是，`metadefs` 主要给 Horizon 控制台和外部工具提供下拉引导与校验参考，在默认 API 写入路径上依然属于「软约束」——这是为了兼容大量历史镜像的旧属性而不至于一升级就报错，所以它扮演的是治理字典而不是硬防火墙。

真正让这些元数据产生「生死裁决权」的环节，是 [[云原生/OpenStack/04 Nova 架构与调度——API、Scheduler 与资源模型|04 Nova 架构与调度]] 里介绍过的调度链路：`flavor` 描述的是「租户要多大规格」，`min_disk` / `min_ram` 负责拦截小于底盘要求的规格，而调度器里的 `ImagePropertiesFilter` 会把镜像 `properties`（例如 `hw_cpu_arch=aarch64` 或特殊 `hw_rng_model`）逐项拿去跟候选计算节点的能力做比对。如果一份镜像漏标或写错了硬件架构属性，它带来的临床表现甚至会横跨两层——调度阶段直接报 `No valid host`，或者调度过去了却在 libvirt 启动阶段卡死在黑屏。

因此，我建议你在每次新镜像发布前，务必把它的 `properties` 导出跟上一版稳定镜像做一次自动化 `diff` 比对，属性回归比镜像内装错一个小工具更容易造成大面积的平台故障。

## 镜像制作流水线实战：离线定制、去个性化清理与本地 NoCloud 闭环

明确了契约之后，我们终于可以走进「中央厨房」，亲手搭起一条工程化、可重复、可追溯的云镜像制作流水线。

先来看看业界常见的三条制作路线各自的取舍。

| 制作路线 | 实施方法 | 核心优势 | 主要代价与风险 | 推荐定位 |
| :--- | :--- | :--- | :--- | :--- |
| 官方云镜像 + 离线定制 | 以发行版 Cloud Image 为底座，用 `libguestfs` 注入补丁与配置 | 最快、最稳，已内置云化生态与 `virtio` 驱动 | 深度裁剪自由度受限于上游底包 | 生产主力（建议覆盖 80% 场景） |
| 从 ISO 零开始安装 | 通过 KVM/Packer 引导最小 ISO，脚本化完成分区与云化改造 | 体积、安全基线、内核参数 100% 可控 | 工序最多、易漏引导方式（BIOS/UEFI）或组件 | 强合规/极简安全基线镜像 |
| 运行实例快照转镜像 | `openstack server image create` 固化现网环境 | 无需重新构建，贴近当前调试态 | 极易继承 SSH 主机密钥、`machine-id`、业务残余数据与脏状态 | 仅限临时环境固化，禁止直作标准镜像 |

如上表所示，成熟团队最健康的组合是：日常通用镜像走「官方云镜像 + 离线定制」，少数强安全基线走 Packer 自动化 ISO 构建，而「快照转镜像」严格限制在临时应急固化场景。

无论走哪条路线，一个合格的 Linux 云镜像（我们以 Ubuntu Server 24.04 为例）在逻辑上都必须走完五个关键工序：第一，最小化基础盘（建议根盘直接用裸分区而不建复杂 LVM，`growpart` 扩容最可靠，并且提前锁定引导方式与目标集群固件一致——BIOS 还是 UEFI）；第二，安装云化三件套及扩容工具：`cloud-init`（对接元数据做首启配置）、`qemu-guest-agent`（与 libvirt 通信）、`acpid`（响应控制台软关机）以及 `cloud-guest-utils`（提供 `growpart`；注：Windows 镜像额外需要注入 `virtio-win` 驱动并写入注册表，这也是 Windows 镜像制作门槛高得多的原因）；第三，显式锁定 `cloud-init` 数据源白名单并约定默认免密/密钥登录用户（绝不在镜像里硬编码静态弱密码）；第四，彻底执行去个性化清理（擦除 SSH host key、`machine-id`、apt 缓存、历史命令、残留 MAC 绑定配置和临时日志），防止成百上千台克隆机共用同一对主机密钥或 DHCP client-id 撞车；第五，格式压扁转换、打标版本化名称入库并完成冒烟验证。

为了把这一套工序彻底自动化、塞进 CI 流水线而不再手工打开图形界面点虚拟机，我们可以直接动用 `libguestfs-tools` 里的两把神兵：`virt-customize` 负责「做加法」，`virt-sysprep` 负责「做减法」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    BASE["1. 固定版本基线镜像<br/>(官方 Cloud Image / Packer ISO)"] --> CUST["2. virt-customize 做加法<br/>装包 / 锁 datasource_list / 调配置"]
    CUST --> SYS["3. virt-sysprep 做减法<br/>清 hostkey / machine-id / 日志"]
    SYS --> CONV["4. qemu-img convert<br/>压扁 backing file + 转 qcow2/raw"]
    CONV --> LOCAL["5. 本地 NoCloud 验证<br/>seed.iso + virt-install 冒烟"]
    LOCAL --> UP["6. openstack image create<br/>写 properties + builder_commit"]
    UP --> SMOKE["7. 云上最小规格验收<br/>校验开机/扩容/软关机/agent"]

    classDef step fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef pub fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class BASE,CUST,SYS,CONV step
    class LOCAL,SMOKE gate
    class UP pub
```

图 3 基于 `libguestfs` 离线定制、`NoCloud` 本地闭环与 Glance 版本化入库的自动化镜像流水线

顺着上图，我们把关键的实操命令串起来逐条看清楚：

```bash
# 1. 加法：离线安装云化组件、启用 guest agent 并收窄 cloud-init 数据源探测白名单
$ virt-customize -a ubuntu-24.04-work.img \
  --install cloud-init,qemu-guest-agent,acpid,cloud-guest-utils \
  --run-command 'systemctl enable qemu-guest-agent' \
  --write '/etc/cloud/cloud.cfg.d/99_datasource.cfg:datasource_list: [ OpenStack, ConfigDrive, None ]'

# 2. 减法：按显式清单去个性化（切记勿盲目全清以免抹掉刚写入的出厂配置）
$ virt-sysprep --list-operations | grep -E "ssh-hostkeys|machine-id|logfiles|tmp-files|net-hwaddr|bash-history"
$ virt-sysprep -a ubuntu-24.04-work.img \
  --enable ssh-hostkeys,machine-id,logfiles,tmp-files,net-hwaddr,bash-history

# 3. 压扁依赖链并产出入库镜像（file 后端可用 -c 压缩 qcow2；Ceph RBD 建议直接 -O raw）
$ qemu-img convert -f qcow2 -O raw ubuntu-24.04-work.img ubuntu-24.04-20261201.raw

# 4. 入库并写入完整契约属性与构建追溯号
$ openstack image create "ubuntu-24.04-cloudimg-20261201" \
  --file ubuntu-24.04-20261201.raw \
  --disk-format raw --container-format bare \
  --min-disk 10 --min-ram 1024 \
  --property os_type=linux --property os_distro=ubuntu --property os_version=24.04 \
  --property hw_disk_bus=virtio --property hw_vif_model=virtio \
  --property hw_qemu_guest_agent=yes \
  --property builder_commit="$(git rev-parse --short HEAD)"
```

请你特别留意第二步里 `--enable` 显式列出清理项这个细节：去个性化的边界是「删掉这台制作机留下的身份指纹」，而不是「清空我们刚装进去的出厂配置」；如果误用会抹除 `cloud-init` 定制片段的破坏性操作，做出来的镜像反而变废了（同时不同发行版 `libguestfs` 支持的操作名略有差异，先执行 `--list-operations` 确认一下再写进脚本最稳妥）。

在真实 CI 流水线里，去个性化之所以值得逐项盯死，是因为漏掉任何一项都会在新克隆出来的大批量虚拟机身上酿成极具迷惑性的生产事故。下面这四类高频反例，几乎每个自建镜像的团队都踩过至少一次：

第一类反例是漏清或误删 `machine-id`（`/etc/machine-id` 与 `/var/lib/dbus/machine-id`）。如果制作机上留着一个非空的 `machine-id` 直接封装成母镜像，克隆出来的 50 台虚拟机就会共享一模一样的机器标识——在使用 `systemd-networkd` 或老版 Ubuntu Netplan 默认按 DUID/IAID 识别客户端的 DHCP 环境里，DHCP 服务器会把这 50 台不同 MAC 的新虚机误判为同一台设备续租，反复回收并下发同一个 IP 地址，导致新开机集群大面积 IP 冲突掉线；同时监控 Agent、日志指纹甚至某些分布式注册表也会互相覆盖串台。另一个极端则是粗暴执行 `rm -f /etc/machine-id` 把文件整个删没了，部分系统下这会导致 `systemd-journald` 无法持久化写日志；正确做法是用 `--truncate /etc/machine-id` 把它保留并清空为 `0` 字节空文件，让新虚机首启时由 `systemd` 自动生成全新唯一 ID。

第二类反例是漏清 `ssh-hostkeys`（`/etc/ssh/ssh_host_*_key*`）。如果母镜像里躺着一对制作机遗留下来的 RSA 或 ED25519 主机私钥，线上基于它拉起的 200 台业务机不仅会共享一模一样的 SSH 指纹，一旦其中任意一台边缘机器失陷泄露私钥，攻击者就可以对同镜像的其他机器发起透明中间人劫持，安全审计根本无法区分；清理干净后，新虚拟机首启时由 `cloud-init` 的 `ssh` 模块或系统 `sshd-keygen.service` 按需自动重新生成唯一密钥对。

第三类反例是漏清 udev 持久网卡规则与静态 MAC 绑定（`/etc/udev/rules.d/70-persistent-net.rules`、RHEL/Rocky 系 `ifcfg-eth0` 里的 `HWADDR=` 与 `UUID=`，以及 Netplan 配置里硬编码的 `macaddress`）。如果制作机把自己的 MAC 地址死死写进了持久规则里，当 Neutron 给新虚拟机分配了一张全新随机 MAC（如 `fa:16:3e:...`）时，新内核就会把 `eth0` 留给「早已消失的旧网卡」，把真实新网卡重命名成 `eth1` 或 `ens4`——于是预置针对 `eth0` 的 DHCP 配置彻底匹配落空，新虚机状态明明 `ACTIVE`，开机后却连 IP 都拿不到。由于部分版本的 `virt-sysprep` 中对应操作名写作 `udev-persistent-net` 或 `net-hwaddr`，最稳妥的办法是在脚本里同时显式删除旧 udev 规则文件。

第四类反例则是遗漏 `/var/lib/cloud/*` 的初始化状态残留。只要你在制作过程中哪怕试着拉起过一次镜像却没执行 `cloud-init clean --logs`，`/var/lib/cloud/instance/` 就会把制作时的旧 `instance-id` 缓存下来，新虚拟机开机时 `cloud-init` 一眼看到标记以为自己已经初始化过了，直接跳过所有 `per-instance` 模块，导致租户在创建虚机时传入的 `user-data` 和 SSH 公钥全被静默无视。

因此，在把镜像真正送进 `NoCloud` 验证和 Glance 入库之前，我强烈建议在 CI 里加一道只读出厂质检断言，用 `virt-customize` 兜底截断清理，再用 `guestfish --ro` 机器校验每一项身份指纹都已经归零：

```bash
# 兜底清理 udev 持久网卡规则、cloud-init 旧缓存并把 machine-id 截断为空文件
$ virt-customize -a ubuntu-24.04-work.img \
  --delete '/etc/udev/rules.d/70-persistent-net.rules' \
  --delete '/var/lib/cloud/instances' \
  --truncate '/etc/machine-id' \
  --run-command 'rm -f /etc/ssh/ssh_host_* /root/.ssh/authorized_keys'

# 只读质检断言：任何一项不达标立即阻断流水线上传
$ guestfish --ro -a ubuntu-24.04-work.img -i <<'EOF'
filesize /etc/machine-id
is-file /etc/udev/rules.d/70-persistent-net.rules
ls /etc/ssh
is-dir /var/lib/cloud/instances
ls /var/lib/cloud/instances
EOF
```

上面 `guestfish --ro` 加了只读保护标志，不会对镜像产生任何意外改动；我们在 CI 解析脚本里只要断言 `filesize /etc/machine-id` 返回 `0`、`is-file` 对旧 udev 规则返回 `false`、`/etc/ssh` 中不存在 `ssh_host_*` 文件以及 `/var/lib/cloud/instances` 为空目录，就能在入库前把九成九的克隆污染隐患彻底拦截在构建机里。

同时，为了让你彻底看清 Glance 镜像在云上启动后到底是怎么把 Nova/OpenStack 的元数据「吃」进系统里的，下面我贴出一份真实 OpenStack 元数据端点（`http://169.254.169.254/openstack/latest/meta_data.json`）的典型载荷片段：

```json
{
  "uuid": "8d1f4c09-6e2b-4d77-9a10-2b3c4d5e6f70",
  "hostname": "app-prod-01.novalocal",
  "name": "app-prod-01",
  "public_keys": {
    "ops-key": "ssh-ed25519 AAAA... ops@corp"
  },
  "availability_zone": "nova",
  "random_seed": "BASE64_ENTROPY_BYTES..."
}
```

对照这份 JSON，虚拟机首次启动时的 `cloud-init` 接力就会显得无比清晰：`uuid` 被写进 `/var/lib/cloud/data/previous-instance-id` 作为「是否换了一台新实例」的唯一判据；`hostname` 驱动主机名设置模块写入 `/etc/hostname`；`public_keys` 注入默认用户的 `~/.ssh/authorized_keys`（这也是为什么镜像里绝不能预留固定 `root` 弱密码）；而 `random_seed` 则用来提前喂饱新虚拟机贫瘠的内核熵池，让刚刚被清空重新生成的 `ssh_host_*` 密钥和 TLS 随机数不必在启动早期傻等熵池阻塞。

与 `meta_data.json` 并排放在 `/openstack/latest/`（或 `ConfigDrive` 只读盘 `config-2` 卷标）下面的另外两份关键文件也值得认清：`network_data.json` 负责向无 DHCP 或多网卡环境精确下发接口链路、IPv4/IPv6 地址、静态路由与 DNS；`user_data` 则是租户创建虚拟机时传入的 `#cloud-config` YAML 或首启脚本。如果你的团队习惯从最小 ISO 自建精简镜像，务必确认镜像里不仅装了 `cloud-init`，还同时保留了对应的网络配置后端（例如 Ubuntu 上的 `netplan.io` + `systemd-networkd` 或 RHEL/Rocky 上的 `NetworkManager`）——否则即便 `Port Binding` 正常、元数据也顺利拉到了 `network_data.json`，`cloud-init` 在渲染网络配置时依然会因为找不到可用 renderer 而静默失败，让新虚拟机卡在「控制面一切 `ACTIVE`、业务 SSH 完全失联」的尴尬境地。

同时别忽略黄金镜像分区布局里的一处老坑：`growpart` 自动扩容根分区能成功的前提，是根分区（例如 `/dev/vda1`）必须位于整块虚拟磁盘分区表的最末尾，后面不能再紧跟着一块交换分区 `/dev/vda2` 或单独的数据分区。早期不少运维按物理机习惯从 ISO 装系统时顺手划出了「根分区 10G + 末尾 swap 分区 2G」，做成云镜像后哪怕租户买了 `200 GiB` 的高配规格，开机后 `growpart /dev/vda 1` 也会因为尾部空间被 swap 分区死死顶住而报错 `NOCHANGE: no free space`，根盘永远卡死在 `10 GiB`。因此在制作黄金镜像时，统一采用单根分区居末布局（如确实需要 swap，改用随磁盘扩容弹性调整的 `swapfile`），或者干脆交由官方 Cloud Image 默认布局托管，才能保证后续任意大规格实例都做到开箱即扩。

> [!warning] 注意：`libguestfs` 的高权限操作与来源信任边界
> `virt-customize` 会拉起一个临时 appliance 内核以 `root` 身份读写镜像内的文件系统，甚至会执行镜像包管理器和脚本；绝不要在生产宿主机上对来路不明的第三方镜像直接跑 `virt-customize`，必须先用 `virt-inspector` 等只读工具核验并在隔离的构建机里执行。

如果某次确实需要用 `openstack server image create` 从现有实例拍快照转镜像，请一定守死「先停机（保证文件系统一致性）、再清理（删业务数据、日志、SSH host key、`machine-id` 和 `/home` 下残留授权密钥）、后快照」的三步纪律，并且提前心里有数：快照登记出来的 `min_disk` 会锁定为源实例 `flavor` 的整盘大小（即便里面只用了 `3 GB`，一个 `100 GB` 的源实例拍出的快照仍会把后续所有派生虚机逼进 `>=100 GB` 的大规格）。

另外，图中第 5 步的「本地 `NoCloud` 验证闭环」是我特别推荐你加进镜像开发工作流里的省时利器。过去调一行 `user-data` 语法往往得经历「上传几 GB 到 Glance -> 等调度开机 -> 登录实例看失败 -> 删机重来」的漫长循环，其实只要利用 `cloud-init` 内建的 `NoCloud` 数据源，我们在开发机本地两行命令就能跑通一模一样的初始化验证：

```yaml
# meta-data
instance-id: iid-local-smoke-01
local-hostname: img-smoke-01
```

```yaml
# user-data
#cloud-config
users:
  - name: ubuntu
    sudo: ALL=(ALL) NOPASSWD:ALL
    groups: sudo
    shell: /bin/bash
    ssh_authorized_keys:
      - ssh-ed25519 AAAA... dev@local
ssh_pwauth: false
chpasswd:
  expire: false
  users:
    - name: ubuntu
      password: "replace-with-hashed-or-temp-value"
      type: text
runcmd:
  - echo "cloud-init smoke ok" > /var/tmp/smoke.flag
```

```bash
# 打包成卷标为 cidata 的种子 ISO 并挂载给本地 KVM 验证
$ genisoimage -output seed.iso -volid cidata -joliet -rock user-data meta-data
$ virt-install --name img-smoke --memory 2048 --disk ubuntu-24.04-work.img \
  --cdrom seed.iso --import --noautoconsole
```

注意 `user-data` 里 `chpasswd` 这一段采用的已经是新版 `cloud-init` 推荐的 `users:` 列表结构（早年老教程里的 `list:` 写法在新版中已经弃用甚至失效）；本地 `genisoimage` 只要打上 `-volid cidata` 卷标，`cloud-init` 就会在无网络阶段立刻认出它并完整演练主机名设置、密钥注入、分区扩容和 `runcmd`，把单轮调试反馈从十几分钟压进了半分钟以内。

## cloud-init 机制深潜与镜像运维治理：缓存预热、签名信任链与故障速查

把镜像成功送进 Glance 并通过了本地 `NoCloud` 冒烟，接下来我们再把「虚拟机出厂后最后一公里」的执行者——`cloud-init`（2008 年前后起源于 Canonical，最初叫 `ec2-init`）的内部时序彻底扒开。

很多工程师以为 `cloud-init` 就是开机时随便跑一段 Shell 脚本，其实它是一套严格依赖 `systemd` 顺序编排的四阶段状态机。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S1["1. init-local<br/>(cloud-init-local.service)<br/>无网络：探 ConfigDrive/NoCloud<br/>识别 instance-id"] --> S2["2. init<br/>(cloud-init.service)<br/>拉起网络：请求 169.254.169.254<br/>获取 meta-data / user-data"]
    S2 --> S3["3. modules --config<br/>(cloud-config.service)<br/>写主机名 / SSH / 用户 / 源"]
    S3 --> S4["4. modules --final<br/>(cloud-final.service)<br/>跑 runcmd / scripts-user / 装包"]

    classDef stage fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class S1,S2,S3,S4 stage
```

图 4 `cloud-init` 在 Linux 虚拟机首次启动时的四个 `systemd` 阶段与核心职责

如上图所示，这四个阶段配合每个模块自身的执行频率标记（`per-once` 全局仅跑一次、`per-instance` 仅在 `instance-id` 变化时重跑、`per-always` 每次重启都跑），精确掌控了实例的出厂状态；比如根分区扩容 `growpart`/`resizefs` 和用户创建 `users-groups` 是 `per-instance`，而设置主机名 `set_hostname` 在默认配置里通常是 `per-always`。

而在 OpenStack 环境里，它获取元数据通常有两条通道：一条是通过 HTTP 访问固定链路本地地址 `169.254.169.254`（依赖 Neutron 的 `qdhcp` 或 `qrouter` 命名空间里的代理转发至 `metadata-agent`，完整网络走线详见 [[云原生/云网络数据面与故障定位/05 DHCP、Metadata 与 cloud-init|DHCP、Metadata 与 cloud-init]]），优势是动态且不占额外虚拟盘；另一条是挂载随实例创建生成的 `ConfigDrive` 只读配置盘，最大优势是完全不依赖 DHCP 与元数据网络链路，所以我们在上一节的配置里特意写了 `datasource_list: [ OpenStack, ConfigDrive, None ]`，既斩断了对 AWS/Azure/GCP 等无关数据源的超时空等，又保留了双保险（如果平台开了 `force_config_drive` 则优先从本地盘毫秒级读完）。

在线上遇到任何初始化怪事，第一时间先用统一取证三件套：`cloud-init status --long`（一眼看清停在哪个阶段和报错耗时）、`/var/log/cloud-init.log`（看决策过程：选中了哪个数据源和网络渲染器）以及 `/var/log/cloud-init-output.log`（看 `runcmd` 等脚本的标准输出与报错）。

顺手记住一个极大的效率技巧：调试 `user-data` 时千万别改一行就删机重建一次，只要在测试虚拟机里敲一条 `sudo cloud-init clean --logs && sudo reboot`，清空之前的 `instance-id` 状态标记，重启后所有 `per-instance` 模块就会原汁原味重新演练一遍。

**在真实生产环境里，九成以上的 `cloud-init` 工单都可以归结为三大经典故障：版本渲染器错配、状态残留与契约误解。**

第一个经典故障是网络不生效或开机卡在网络阶段数分钟：老版本 `cloud-init` 在新版 Ubuntu 上误选了早已淘汰的 `ENI` 渲染器把配置写进了无人问津的 `/etc/network/interfaces`，而系统实际由 `netplan`/`systemd-networkd` 接管；或者制作时漏清了旧网卡 MAC 绑定配置，新虚机网卡名与 MAC 对不上。第二大故障是「我明明用 `hostnamectl` 改了主机名，重启后又变回去了」，根因往往只是 `set_hostname` 模块按 `per-always` 契约忠实覆盖回了元数据名字，如果业务需要自己掌握命名权，只需在配置里加上 `preserve_hostname: true`。第三大故障是密码注入登不上去，按顺序排查三层立刻水落石出：`sshd_config` 是否还锁着 `PasswordAuthentication no`、`user-data` 是否开了 `ssh_pwauth: true`，以及 `chpasswd` 是否用了前面演示的新版 `users:` YAML 结构。

再把视角拉回到平台运维层，镜像库上线后长期稳定运转还依赖三件「看不见的基础设施」：

- 第一件是 Nova 计算节点的 `_base` 缓存管理与预热：使用本地盘或非 RBD 后端时，计算节点首次拉起某镜像会把它下载并转码缓存在 `/var/lib/nova/instances/_base/` 目录里（文件名取 `sha1(image_id)`；若同时开启 `use_cow_images = True`，每台实例的根盘 `disk` 其实只是指向该 `_base` 文件的本地 `qcow2` 增量叠加层，这也是为什么你在宿主机上用 `rm` 手工删除 `_base` 文件会瞬间让所有存活实例报 I/O 错误或者无法重启）。Nova 缓存管理器会按周期（`image_cache_manager_interval` 默认 `2400` 秒、未引用保护阈值 `remove_unused_original_minimum_age_seconds` 默认 `86400` 秒）先扫描本机所有存活域与待迁移目录的引用关系，确认零引用后才安全回收，因此任何时候都不允许人工直接清理 `_base`。另外，虽然本地 `_base` 缓存把同镜像的「第二台以后」拉起压到了秒级，但每当大版本黄金镜像首次发布时，建议借助轻量预热任务或按可用区拉起测试机把新镜像提前落进主力计算节点缓存（或直接配合 Ceph RBD 共享分层克隆绕开单机预热），避免把几分钟的冷拉取延迟转嫁给第一个创建实例的业务方——直接观测发布后首台 vs 第二台实例的 P99 开机耗时曲线就能验证预热成效。同时别忽略一个容易误判的小细节：用 `ls -lh` 查看 `_base` 里的转换后 `raw` 镜像会看到巨大的逻辑虚拟容量，实际占用的物理磁盘块数量必须用 `du -sh` 或 `qemu-img info` 里的 `disk size` 核对，否则很容易误以为缓存盘已经爆满。
- 第二件是存储膨胀治理：上传时利用 `qemu-img convert -c` 压缩 `qcow2`（只省上传和缓存空间，不拖慢运行态 CPU）、大规模优先上 Ceph RBD 吃分层克隆物理去重红利，并用 `deactivated` 冻结配合保留策略定期归档旧版本，绝不让每个小补丁的镜像无限堆积成 TB 垃圾堆。
- 第三件是可见性分级与镜像签名信任链：Glance 提供 `private`（本租户）、`shared`（需对方项目双向 accept 成员关系，退订清理时两端都要删避免留幽灵记录）、`community`（公开但不担责）和 `public`（仅管理员可设的全平台标准镜像，每次更新等同一次全平台变更发布）四档可见性。在金融或强合规场景下，还可以把制作端私钥签出的摘要写进 `img_signature`、`img_signature_hash_method`、`img_signature_key_type` 和 Barbican 公钥证书 UUID `img_signature_certificate_uuid`，并在 Nova 打开 `[glance] verify_glance_signatures = True`；不过一定要厘清边界——签名验证防的是「镜像在传输和存储链路里被篡改」，绝不证明镜像内部没有恶意后门，最终仍依赖制作流水线本身的信任与审计。

最后，我把镜像全链路横跨控制面、数据面与客体 `cloud-init` 的经典故障收拢进了下面这张速查决策图，方便值班时按症状直击根因。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    ERR["镜像相关报障"] --> T1{"发生在哪一阶段？"}
    T1 -->|"上传阶段"| U1["卡在 saving：查后端存储/进程被杀<br/>确认故障后删僵尸重传<br/>报 413：查 image_size_cap"]
    T1 -->|"调度/拉起阶段"| U2["No valid host：查 min_disk 与<br/>ImagePropertiesFilter 错配属性<br/>无法引导：qemu-img info 查<br/>backing file 与 BIOS/UEFI"]
    T1 -->|"开机慢/下载慢"| U3["file 后端带宽瓶颈或未预热<br/>未锁 datasource_list 超时等待<br/>缺少 virtio 驱动退化 IDE"]
    T1 -->|"开机后初始化失败"| U4["cloud-init status --long<br/>看 init-local/init/config/final<br/>查 renderer、preserve_hostname 与 chpasswd"]

    classDef root fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class ERR root
    class T1 dec
    class U1,U2,U3,U4 act
```

图 5 Glance 镜像上传、Nova 调度引导与 `cloud-init` 初始化全链路故障速查路径

如上图所示，真正高效的排障从来不是登录服务器盲翻日志，而是先按故障出现的生命周期阶段切出唯一责任面：控制面元数据与调度去查 `openstack image show` 和 Nova Scheduler 日志，格式与缓存去查 `qemu-img info` 和 `_base` 目录，初始化失败就直接钻进虚拟机查 `cloud-init` 的三件套日志。日常治理上，我建议每周定时导出一次 `openstack image list --long` 并跟上周基线做 diff 审计——那些长期挂在 `saving` 的僵尸记录、意外被改成 `public` 的测试镜像、莫名膨胀几倍的胖版本，都会在几行 `diff` 里无所遁形。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack 镜像服务 Glance 的架构演化、存储后端与格式边界、元数据契约，以及云镜像制作流水线和 `cloud-init` 排障实践。

回顾整条主线，我们先确立了「Glance 是冷链登记契约、制作工具链才是中央厨房」的职责边界，梳理了 Queens 版本移除 `glance-registry` 后的统一 `glance-api` 以及 Glance v2 次版本发现（而非微版本请求头）的事实；接着比较了 `file`、Ceph RBD、Swift 与 S3 后端在「与下游亲密度」上的权衡，拆解了上传与可互操作导入状态机、直连克隆安全边界（`show_image_direct_url` vs `show_multiple_locations`），以及 `qcow2` `backing file` 压扁铁律；随后剖析了 `properties`、`metadefs` 与 Nova `ImagePropertiesFilter` 的联动关系；最后完整落地了 `virt-customize` + `virt-sysprep` + `NoCloud` 本地闭环流水线，并深入拆解了 `cloud-init` 四阶段与三大经典故障、`_base` 缓存预热及签名信任链边界。

归根结底，Glance 自身没有炫技的分布式算法，它把全部功力都花在了「让每一份出厂底盘的契约清晰可验」上；而一朵云真正的开机体验与安全水准，则由契约之外那条自动化、版本化、去个性化的镜像制作流水线决定。在下一篇文章中，我们将离开计算与块存储主线，去认识 OpenStack 里最古老、甚至比 OpenStack 名字本身更早诞生的组件——[[云原生/OpenStack/10 Swift 对象存储——环状数据结构与 Ceph RGW 对比|10 Swift 对象存储]]，看看它独特的 Ring 环状数据结构与 Ceph RGW 之间究竟该如何取舍。

## 参考资料

1. OpenStack Documentation, *Glance Architecture, Backends & Interoperable Image Import*: https://docs.openstack.org/glance/latest/admin/
2. OpenStack Security Note OSSN-0065, *Glance Image Location / Multiple Locations Security Guidance*: https://wiki.openstack.org/wiki/OSSN/OSSN-0065
3. OpenStack Documentation, *Nova ImagePropertiesFilter & Signature Verification*: https://docs.openstack.org/nova/latest/admin/scheduling.html
4. cloud-init Official Documentation, *Boot Stages, Datasources & Module Reference*: https://cloudinit.readthedocs.io/en/latest/
5. libguestfs Official Manual, *virt-customize & virt-sysprep*: https://libguestfs.org/virt-sysprep.1.html
6. OpenStack Release Notes, *Deprecation and Removal of glance-registry (Pike / Queens)*: https://releases.openstack.org/queens/
7. 站内关联专栏：[[云原生/OpenStack/04 Nova 架构与调度——API、Scheduler 与资源模型|04 Nova 架构与调度]] · [[云原生/OpenStack/08 Cinder 块存储——卷生命周期与 Ceph RBD 后端|08 Cinder 块存储]] · [[云原生/云网络数据面与故障定位/05 DHCP、Metadata 与 cloud-init|DHCP、Metadata 与 cloud-init]] · [[云原生/OpenStack/10 Swift 对象存储——环状数据结构与 Ceph RGW 对比|10 Swift 对象存储]]
