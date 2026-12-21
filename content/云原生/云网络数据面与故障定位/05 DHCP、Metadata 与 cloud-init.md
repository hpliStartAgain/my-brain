---
title: "05 DHCP、Metadata 与 cloud-init"
date: 2026-12-16
tags: [云原生, 网络, OpenStack, 虚拟化, 故障排查]
keywords: [DHCP, DORA, qdhcp, dnsmasq, Option 121, Metadata, 169.254.169.254, HMAC-SHA256, cloud-init, ConfigDrive, 启动依赖]
aliases: [DHCP与Metadata和cloud-init, 虚机启动网络依赖排查]
---

# 05 DHCP、Metadata 与 cloud-init

**摘要：**

虚拟机刚开机的前六十秒，往往是最容易出现「症状与根因彻底错位」的一段黑盒时间：业务侧报障说 SSH 公钥没注入、主机名还是默认的 `localhost`、初始化脚本没有执行完，表面看像操作系统或镜像制作故障，顺着启动链反向追查却发现真正的断点卡在网络命名空间里的一条 DHCP 静态路由、一段被错误卸载的 UDP 校验和，或者新扩容节点上的 `metadata_proxy_shared_secret` 签名错配。本文沿同一套 Neutron ML2/OVS 拓扑，把虚拟机启动依赖拆解成「DHCP 获取地址与下发 Option → Metadata 经 `qdhcp`/`qrouter` 代理与 HMAC-SHA256 鉴权取数 → `cloud-init` 四阶段状态机与幂等信号文件」这条串联链，同时覆盖控制面 `ACTIVE` 假象、多网卡路由竞争、私建 DHCP 防欺骗、`l2population` 广播可达性、HAProxy 与 Unix Socket inode 失联、`network_data.json` 与 `oslo_cache` 缓存、`http_proxy` 与 SSRF 安全边界以及黄金镜像清理陷阱，并结合真实的 `tcpdump` DORA 报文、`dhclient` 退避日志、`ip netns exec qdhcp-...` 里的 `dnsmasq` 静态参数与校验和规则、`curl -sv http://169.254.169.254/...` 状态码、签名伪代码、`cloud-init analyze show` 输出、状态 JSON 核验及金丝雀巡检脚本，讲清每一跳的报文真相、并发瓶颈与三段式实战排查顺序，同时对照 `ConfigDrive` 与 OVN 本地代答的替代边界，帮助你在排障现场迅速区分共享基础设施故障、批量并发雪崩与单机镜像配置缺陷。

## 启动前六十秒的串联依赖链：为什么 DHCP 故障常伪装成系统配置失败

今天我和你分享的主题是：虚拟机启动前六十秒里依次运转的 DHCP、Metadata（元数据）与 `cloud-init` 这条串联依赖链，以及当它某一环断裂时，我们该怎么用真实报文、命名空间进程和系统日志把根因精准揪出来。

在上一篇文章 [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|04 安全组、conntrack、NAT 与连接异常]] 中，我们已经讲清了运行期的一条连接为什么会被安全组拦截、被 `nf_conntrack` 超时遗忘，或者因为 SNAT 端口耗尽而失败。

不过，对于一台刚刚从镜像拉起来的全新虚拟机来说，在它真正开始对外承接业务流量之前，必须先跨过一道更早的启动门槛：先从网络拿到 IP 地址、默认路由与静态路由，再拿回属于自己的实例元数据（主机名、SSH 公钥、`user-data`），最后由客户机操作系统内部的初始化程序把这些信息逐项写进系统配置。

这道门槛之所以在生产里频频误导排查方向，核心原因在于它是一条严格串联的依赖链：如果第一环 DHCP 拿错了 Option `121` 静态路由，虚拟机表面上其实「有网、也能 ping 通业务网关」，可紧接着第二环去请求 `169.254.169.254` 就会超时，第三环 `cloud-init` 等不到元数据只好放弃退出——最终呈现在用户眼前的症状是「主机名没生效、SSH 公钥登不进去」，几乎没人能一眼想到病根竟然躺在 `qdhcp` 命名空间的 `dnsmasq` 配置文件里。

我们可以先借用日常生活里的「酒店入住流程」做个直观理解：DHCP 就像去前台领房卡，连门都进不去后面就无从谈起；Metadata 就像顺手拿走那张写着房间号、网络密码和注意事项的入住须知；`cloud-init` 则是进门之后按照须知把灯、空调和网络设备逐一配置就绪。

当然，这个类比有一条必须划清的边界：人办入住时每一步都睁着眼睛看得清清楚楚，一旦没拿到须知自己立刻就会发现；可虚拟机开机的全过程在十几秒到几十秒之间由内核、DHCP 客户端、命名空间代理和 `systemd` 全自动接力完成，中间环节默认不向控制台吐出显眼的告警，因此「可见性」才是排查启动依赖链的核心难点。

如果把虚拟机从 QEMU 拉起到业务就绪的这前六十秒拆开按时间轴排布，你会看到五次清晰的跨边界交接：首先是计算节点上的 `nova-compute` 等到 `ovs-agent` 发来 `network-vif-plugged` 异步回调（这部分控制面握手我们在 [[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|06 Neutron 架构]] 里拆解过）后才真正启动虚拟 CPU；接着 Guest OS 内核加载 `virtio-net` 驱动并拉起 DHCP 客户端；随后通过 `tap` 和 `br-int` 完成 DHCP 交互并写入网卡 IP 与路由；再往后 `cloud-init` 启动网络阶段并向 `169.254.169.254` 发起 HTTP 请求；最后 `cloud-init` 写入主机名、SSH 公钥并执行用户脚本，直到写入 `boot-finished` 文件才算真正交棒给业务进程。

也就是说，平台监控里常说的「弹性扩容可用时间 SLO」，绝不能只算控制面把虚拟机状态翻成 `ACTIVE` 的那几秒，而必须把「创建调度 + DHCP 交互 + 元数据拉取 + `cloud-init` 脚本执行」这四段耗时完整加起来。这里面其实还藏着一个和 Kubernetes 类似的经典误解：OpenStack 把虚拟机标成 `ACTIVE`，仅仅等同于 libvirt 已经把 QEMU 进程拉起来、并没有卡在 `vif_plugging_timeout`，它压根不知道客户机里有没有拿到 IP、连没连上 `169.254.169.254`、以及初始化脚本是不是早就退出报错了——这就像容器变成 `Running` 并不代表 `readinessProbe` 已经放行流量一样。

另外，当一台业务虚机同时挂载了两张以上网卡（比如 `eth0` 走业务子网、`eth1` 走存储或内部心跳子网）时，启动依赖链里会多出一类极易被忽略的干扰项：默认路由竞争。如果两张网卡所在子网各自配了 DHCP 服务器且同时向虚机推送了 Option `3` 默认网关或 Option `121` 静态路由，Guest OS 往往会让后完成握手的那张网卡抢走默认路由，结果原本该走 `eth0` 的 `169.254.169.254` 请求或者外部 SSH 回包被误送进没有出口的 `eth1`，在单网卡经验里看起来就像「偶发性网络不通」。

更隐蔽的一点在于镜像引导栈的差异：老旧的 CentOS 7、现代的 Ubuntu `Netplan` 以及超轻量的 Alpine 镜像在 `udev` 网卡命名（`eth0` 还是 `ens3`）、内置 DHCP 客户端（`dhclient`、`systemd-networkd` 还是 `busybox udhcpc`）乃至 `initramfs` 阶段是否提前发起网络请求上各不相同，排查前花五秒钟确认清楚镜像家族和网络管理组件，能帮你避开一大半刻舟求剑式的误判。

为了让整篇文章里的每一条抓包、流表、命名空间进程和日志都前后咬合，我们沿用和上一篇完全一致的 Neutron ML2/OVS 实验环境：租户网络 `net-prod-app`（UUID 为 `a1b2c3d4-5566-4788-99aa-bbccddeeff00`），子网 `10.10.20.0/24`（网关 `10.10.20.1`，MTU 为 `1450`），DHCP 端口 `tap5e6f7a8b-12` 的 IP 是 `10.10.20.2`；刚刚创建启动的虚机 `app-01` 实例 UUID 是 `e4f5a6b7-8899-4011-a2b3-c4d5e6f70819`，项目 UUID 是 `99887766-5544-4322-a100-ffeeddccbbaa`，网卡 MAC 为 `fa:16:3e:1a:2b:02`，控制面为它预分配的固定 IP 是 `10.10.20.15`。

下面这张流程图把这台 `app-01` 从上电启动到业务就绪的完整串联链、失败域归属以及每环断掉后的伪装症状画在了一起。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    BOOT["1. QEMU 上电启动<br/>ovs-agent 已配好 tap 流表"] --> DHCP["2. DHCP（共享服务）<br/>qdhcp 命名空间 dnsmasq<br/>DORA 四步 + Option 26/121"]
    DHCP --> META["3. Metadata（共享服务）<br/>169.254.169.254:80 -> HAProxy<br/>-> Unix Socket -> metadata-agent<br/>-> nova-metadata-api"]
    META --> CI["4. cloud-init（单机独立）<br/>local -> network -> config -> final<br/>读取 user-data 并写入系统配置"]
    CI --> READY["5. 业务就绪<br/>主机名、SSH 公钥、脚本完成"]
    DHCP -.->|"断裂伪装"| S1["无 IP / 无网关 / 缺静态路由"]
    META -.->|"断裂伪装"| S2["能 ping 通，但主机名与公钥未注入"]
    CI -.->|"断裂伪装"| S3["元数据已拿到，但部分脚本报错"]

    classDef ok fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef shared fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef fin fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef fail fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class BOOT,CI ok
    class DHCP,META shared
    class READY fin
    class S1,S2,S3 fail
```

图 1 虚拟机启动前六十秒的三环串联依赖链、共享故障域与伪装症状映射

从上图中不难看出两条在生产排障里价值极高的判断坐标。

第一条坐标是故障域的边界：前两环涉及的 `qdhcp`、`dnsmasq`、`haproxy`、`neutron-metadata-agent` 和 `nova-metadata-api` 全都是多台虚机共用的共享服务，一旦它们宕机、阻塞或者密钥漂移，故障特征一定是「老虚机全都稳如泰山，唯独最近新建启动的一批虚机集体翻车」；相反，第三环 `cloud-init` 跑在各自虚机的 Guest OS 内部，如果全集群只有单台虚机报错，优先怀疑的才是那台虚机自己的 `user-data` 脚本、镜像定制或者端口安全组差异。

第二条坐标是可见性的高低排序：DHCP 有标准的 UDP `67/68` 报文交互，在虚机侧与宿主机侧同时抓包一锤定音，可见性最好；Metadata 是一次标准的 HTTP 请求响应，用 `curl -sv` 看状态码即可定域，可见性居中；而 `cloud-init` 是嵌套多个阶段和缓存标记的自动状态机，若镜像精简导致日志被截断，排障成本最高。

具体到日常取证点位上，第一环 DHCP 的证据分散在虚机 `eth0`、计算节点 `tap` 和网络节点 `qdhcp` 命名空间的 `tcpdump` 与 `/var/lib/neutron/dhcp/<net-id>/` 文件里，典型客户端超时在 `30` 至 `60` 秒；第二环 Metadata 的证据横跨虚机 `curl` 响应、命名空间 `haproxy` 监听、宿主机 `neutron-metadata-agent.log` 和控制节点 `nova-metadata-api.log`，单次请求超时通常为几秒到几十秒；第三环 `cloud-init` 的证据则完全落在虚机内部 `/var/log/cloud-init.log`、`/var/log/cloud-init-output.log` 和 `/var/lib/cloud/instances/<uuid>/` 目录里，默认的 `DataSourceOpenStack` 轮询窗口长达 `120` 秒。把这三份时间尺度和落点印在脑海里，下次面对工单你就不会再把一分钟的 DHCP 退避误当成镜像引导死机。

**排障的第一铁律不是直接钻进报错日志最厚的地方，而是沿着依赖链从「可见性最好、属于共享域」的上游环节依次往下验明正身。**

## 抓包拆解 DHCP 全过程：从 DORA 四步报文、qdhcp 命名空间到 dnsmasq 静态租约

搞清楚了全局坐标，我们立刻从可见性最好、最容易拿到抓包铁证的第一环 DHCP 开始拆解。

按照 RFC 2131 规范，一台虚拟机合法拿到 IP 地址必须完整走完四个交互步骤，业内通常缩写为 DORA：`DHCPDISCOVER`（客户端广播寻找服务端）、`DHCPOFFER`（服务端提供地址与参数）、`DHCPREQUEST`（客户端声明选定该地址）和 `DHCPACK`（服务端正式确认并记入租约）。排查时千万别看到抓包里飘过一条 DHCP 报文就草率宣布「DHCP 通着」，因为大量故障恰恰死在只有 `DISCOVER` 却没有 `OFFER`，或者服务端明明发了 `OFFER` 而客户端却迟迟不回 `REQUEST`。

我们在网络节点上直接钻进 `qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00` 命名空间，在 `tap5e6f7a8b-12` 接口抓取 `app-01` 启动瞬间的完整四报文交互。

```bash
$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 tcpdump -i tap5e6f7a8b-12 -nn -vvv -c 4 'udp port 67 or udp port 68'
09:12:03.101244 IP 0.0.0.0.68 > 255.255.255.255.67: BOOTP/DHCP, Request from fa:16:3e:1a:2b:02, length 300
    DHCP-Message (53), length 1: Discover
    Parameter-Request (55), length 10: Subnet-Mask, Default-Gateway, Domain-Name-Server, MTU, Classless-Static-Route
09:12:03.102118 IP 10.10.20.2.67 > 10.10.20.15.68: BOOTP/DHCP, Reply, length 324
    Your-IP 10.10.20.15
    DHCP-Message (53), length 1: Offer
    Server-ID (54), length 4: 10.10.20.2
    Lease-Time (51), length 4: 86400
    Subnet-Mask (1), length 4: 255.255.255.0
    Default-Gateway (3), length 4: 10.10.20.1
    Domain-Name-Server (6), length 4: 10.10.20.2
    MTU (26), length 2: 1450
    Classless-Static-Route (121), length 12: (169.254.169.254/32:10.10.20.2),(default:10.10.20.1)
09:12:03.103095 IP 0.0.0.0.68 > 255.255.255.255.67: BOOTP/DHCP, Request from fa:16:3e:1a:2b:02, length 312
    DHCP-Message (53), length 1: Request
    Requested-IP (50), length 4: 10.10.20.15
    Server-ID (54), length 4: 10.10.20.2
09:12:03.103910 IP 10.10.20.2.67 > 10.10.20.15.68: BOOTP/DHCP, Reply, length 324
    Your-IP 10.10.20.15
    DHCP-Message (53), length 1: ACK
```

这段不到一毫秒跑完的四报文抓包里，藏着三个直接影响后面两环生死的细节，请你把目光紧紧锁在 `DHCPOFFER` 的选项列表上。

第一个细节是 Option `26`（`MTU: 1450`）。它直接把 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络]] 里算清的那 `50` 字节 VXLAN 封装开销写进了虚机网卡；如果这里漏发了 `1450`，或者某些极简自定义镜像里的 DHCP 客户端没有在 Option `55`（`Parameter-Request`）里主动索要 `MTU`，虚机网卡就会停留在默认 `1500`，一跑大报文马上退化成「小包通、大包断」。

第二个细节是 Option `121`（RFC 3442 无类静态路由）写着 `(169.254.169.254/32:10.10.20.2),(default:10.10.20.1)`——它才是决定虚机能不能找到元数据服务的那张「导航图」。而且按 RFC 3442 规范，只要报文里携带了 Option `121`，大多数标准 DHCP 客户端就会直接忽略独立的 Option `3`（默认网关）；所以服务端下发 Option `121` 时必须顺手把 `default:10.10.20.1` 一并打进去。反过来在精简镜像（例如某些基于 Alpine 或旧版 `busybox udhcpc` 的测试镜像）里，默认回调脚本压根不解析 `staticroutes` 环境变量，就会出现「抓包里清清楚楚有这条静态路由，进虚机敲 `ip route` 却完全看不到 `169.254.169.254`」的隐蔽兼容故障；而 `isc-dhclient` 只有在 `/etc/dhcp/dhclient.conf` 里显式请求了 `rfc3442-classless-static-routes` 且自带 `exit-hooks` 脚本时才会正确写入路由，遇到自定义镜像时务必第一时间核对这一行。

第三个细节则是让无数云平台运维抓狂的「启动慢得像蜗牛」和 UDP 校验和卸载（Checksum Offloading）缺陷。先看一眼虚拟机控制台里经常跳出的 `dhclient` 指数退避重试日志：

```bash
$ journalctl -u dhclient -n 6 --no-pager
Dec 21 09:12:03 app-01 dhclient[412]: DHCPDISCOVER on eth0 to 255.255.255.255 port 67 interval 3
Dec 21 09:12:06 app-01 dhclient[412]: DHCPDISCOVER on eth0 to 255.255.255.255 port 67 interval 8
Dec 21 09:12:14 app-01 dhclient[412]: DHCPDISCOVER on eth0 to 255.255.255.255 port 67 interval 14
Dec 21 09:12:28 app-01 dhclient[412]: DHCPDISCOVER on eth0 to 255.255.255.255 port 67 interval 19
Dec 21 09:12:47 app-01 dhclient[412]: DHCPDISCOVER on eth0 to 255.255.255.255 port 67 interval 16
Dec 21 09:13:03 app-01 dhclient[412]: No DHCPOFFERS received.
```

可以看到，哪怕仅仅是首个包丢了一次或者流表晚落位了两秒钟，DHCP 客户端也会按照随机抖动后的指数退避（从几秒拉长到十几秒、甚至整整卡死 `60` 秒）反复重试；如果我们在虚机侧抓包看到 `tcpdump -vvv` 对服务端发来的 `DHCPOFFER` 打印出了 `bad udp cksum 0x1a2b -> 0x9c4d`，那就彻底实锤是虚拟网卡校验和卸载缺陷了。

为什么会出现坏校验和呢？因为 `dnsmasq` 在 `qdhcp` 命名空间的 `tap` 设备上发出 UDP 回包时，Linux 内核默认开启了 `tx-checksum-ip-generic` 卸载功能，内核协议栈误以为底层物理网卡会替它补算最终校验和，于是先随手塞了个伪头部局部校验和发出去；可惜虚拟 `tap`/`veth` 并没有硬件网卡帮忙收尾，数据包送进虚机 `virtio-net` 后，走 raw socket 直接读帧的老版本 `dhclient` 算一遍校验和对不上，便当场悄无声息地把 `DHCPOFFER` 扔掉了。

为了堵死这个经典的虚拟化暗坑，Neutron 的 DHCP Agent 特意在每个 `qdhcp` 命名空间的 `mangle` 表里塞了一条补算规则，你可以登录网络节点直接检查它在不在，并顺手核对 `ethtool -k` 卸载属性：

```bash
$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 iptables -t mangle -S POSTROUTING
-P POSTROUTING ACCEPT
-A POSTROUTING -p udp -m udp --dport 68 -j CHECKSUM --checksum-fill

$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 ethtool -k tap5e6f7a8b-12 | grep tx-checksumming
tx-checksumming: on
```

看到 `--dport 68 -j CHECKSUM --checksum-fill` 这一行，心里才算踏实：它强迫内核在 UDP `68` 端口回包离开 `qdhcp` 前把真正的软件校验和算完填好。如果你下次在虚机侧 `tcpdump -vvv` 里看到下面这行刺眼的校验和报错，几乎不需要再查别处，直接奔着网络节点补验 `mangle` 规则和虚拟网卡卸载开关就行：

```bash
09:12:03.102480 IP (tos 0x0, ttl 64, id 1284, proto UDP (17), length 352)
    10.10.20.2.67 > 10.10.20.15.68: [bad udp cksum 0x3b1f -> 0xa821!] BOOTP/DHCP, Reply, length 324
```

此外，有时你还会遇到一种与 `mangle` 无关、却同样让人困惑的 DHCP 异常：某个租户在子网里的一台测试虚机里私自装了个 `dnsmasq` 进程试图给同网段发 IP，结果却发现邻居虚机压根不受影响（或者反过来，在某些关闭了端口安全的网络里真的发生了 IP 劫持）。这是因为正常开启了 Port Security 的 Neutron 计算节点会在 `br-int` 与 `iptables_hybrid` 的出向链里显式拦截从普通虚机端口发出的 DHCP Server 回包（UDP 源端口 `67`），只允许 `device_owner=network:dhcp` 的合法端口向外应答；这也是排查「为何测试环境私建 PXE/DHCP 服务器不生效」时最先要核对的防欺骗规则。

与此同时，在 Guest OS 一侧的 `/etc/dhcp/dhclient.conf` 里，还要留意 `supersede`、`prepend` 或删减版 `request` 列表带来的静默覆盖。个别从外部机房迁上云的遗留镜像模板里，老管理员曾经在 `dhclient.conf` 里硬编码了 `supersede domain-name-servers 192.168.100.1;` 或者删掉了 `interface-mtu`、`rfc3442-classless-static-routes` 请求项，结果 `dnsmasq` 乖乖发出了正确的 DNS、MTU `1450` 和 Option `121`，客户机却一字不收全部扔进垃圾桶——遇到「网络节点抓包满分、虚机里配置不对」的反差现象时，一定要进虚机翻一眼 `dhclient.conf` 和 NetworkManager 的连接配置。

接下来我们继续钻进 `qdhcp` 命名空间内部，看一看接口 IP、`dnsmasq` 启动参数以及它背后的三份明文数据文件。

```bash
$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 ip addr show dev tap5e6f7a8b-12
18: tap5e6f7a8b-12: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1450 qdisc noqueue state UNKNOWN group default qlen 1000
    link/ether fa:16:3e:77:88:99 brd ff:ff:ff:ff:ff:ff
    inet 10.10.20.2/24 brd 10.10.20.255 scope global tap5e6f7a8b-12
    inet 169.254.169.254/32 scope link tap5e6f7a8b-12

$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 ps -ef | grep dnsmasq
nobody  19402  1  0 08:00 ?  00:00:03 dnsmasq --no-hosts --no-resolv --pid-file=/var/lib/neutron/dhcp/a1b2c3d4-.../pid --dhcp-hostsfile=/var/lib/neutron/dhcp/a1b2c3d4-.../host --dhcp-optsfile=/var/lib/neutron/dhcp/a1b2c3d4-.../opts --dhcp-leasefile=/var/lib/neutron/dhcp/a1b2c3d4-.../leases --dhcp-range=set:subnet-1111,10.10.20.0,static,255.255.255.0,86400s --bind-interfaces --interface=tap5e6f7a8b-12
```

请盯紧 `ps -ef` 里那个极其关键的参数：`--dhcp-range=set:subnet-1111,10.10.20.0,static,255.255.255.0,86400s`。

**很多人误以为 Neutron 里的 `dnsmasq` 像家用路由器那样自己挑空闲 IP 发出去，其实完全不是——那个 `static` 关键词表明 IP 分配权百分之百攥在 `neutron-server` 的数据库手里，`dnsmasq` 只是一个严格照着 `host` 文件发牌的静态应答机。**

我们直接打开 `/var/lib/neutron/dhcp/a1b2c3d4-5566-4788-99aa-bbccddeeff00/` 目录下的 `host`、`opts` 和 `leases` 三个文件逐行核验一遍：

```bash
$ cat /var/lib/neutron/dhcp/a1b2c3d4-5566-4788-99aa-bbccddeeff00/host
fa:16:3e:1a:2b:01,host-10-10-20-12.openstacklocal,10.10.20.12
fa:16:3e:1a:2b:02,host-10-10-20-15.openstacklocal,10.10.20.15

$ cat /var/lib/neutron/dhcp/a1b2c3d4-5566-4788-99aa-bbccddeeff00/opts
tag:subnet-1111,option:mtu,1450
tag:subnet-1111,option:classless-static-route,169.254.169.254/32,10.10.20.2,0.0.0.0/0,10.10.20.1
tag:subnet-1111,option:router,10.10.20.1
tag:subnet-1111,option:dns-server,10.10.20.2

$ cat /var/lib/neutron/dhcp/a1b2c3d4-5566-4788-99aa-bbccddeeff00/leases
1766394723 fa:16:3e:1a:2b:01 10.10.20.12 host-10-10-20-12 *
1766394723 fa:16:3e:1a:2b:02 10.10.20.15 host-10-10-20-15 *
```

把这三份文件摆在眼前，线上最常见的四类 DHCP 悬案立刻就能一眼看穿。

第一类悬案是消息队列积压引发的 `no address available`：一旦 RabbitMQ 堆积或者某台网络节点的 `neutron-dhcp-agent` RPC 处理延迟，`app-01` 的 MAC `fa:16:3e:1a:2b:02` 还没来得及被写进 `host` 文件并发送 `SIGHUP` 重载，`dnsmasq` 日志里就会吐出一行 `DHCPDISCOVER(tap5e6f7a8b-12) fa:16:3e:1a:2b:02 no address available`，压根不回包。这里顺便解释一个工程细节：Neutron 在新增或删除普通虚机端口时只会原子替换 `host` 文件并向 `dnsmasq` 发送 `SIGHUP` 热加载，并不会重启进程（避免打断正在进行的其他租户握手）；可如果你改了子网级 `opts` 或遇到 `dnsmasq` 僵死，就必须核对 PID 启动时间以及文件 `mtime` 来确认新配置到底有没有被真正吃进去。下面这段常见的服务端日志对比，可以直接用来判别 `dnsmasq` 究竟是在正常发牌还是因为文件滞后拒答：

```bash
Dec 21 09:12:01 net-01 dnsmasq-dhcp[19402]: read /var/lib/neutron/dhcp/a1b2c3d4-.../host
Dec 21 09:12:03 net-01 dnsmasq-dhcp[19402]: DHCPDISCOVER(tap5e6f7a8b-12) fa:16:3e:1a:2b:02
Dec 21 09:12:03 net-01 dnsmasq-dhcp[19402]: DHCPOFFER(tap5e6f7a8b-12) 10.10.20.15 fa:16:3e:1a:2b:02
Dec 21 09:12:08 net-01 dnsmasq-dhcp[19402]: DHCPDISCOVER(tap5e6f7a8b-12) fa:16:3e:1a:2b:99 no address available
```

可以看到，第一行记录了 `SIGHUP` 触发的热加载动作，第二至三行是正常的分配链路，而最后一行针对未知 MAC 的 `no address available` 则直接指明了「端口还没同步到这台网络节点的 `host` 文件」；另外，如果发现虚机拿着老租约来要旧地址被服务端退回，日志里还会出现 `DHCPNAK`，提示客户端丢弃旧租约重新广播申请。

第二类悬案是高可用双 Agent（`dhcp_agents_per_network = 2`）脑裂竞态，以及跨节点广播可达性断裂。网络同时由两台网络节点提供 DHCP 时，如果其中一台节点的 `host` 文件正常而另一台滞后，或者其中一台的 `opts` 漏了 `169.254.169.254/32`，两台 Agent 各自发回不同的 `DHCPOFFER`，虚机先抓到哪一份全看运气——这就解释了为什么同一批创建的十台虚机里，偏偏随机有两三台连不上元数据。反过来，如果 `DHCPDISCOVER` 根本没抵达 `qdhcp` 命名空间，还要顺着计算节点 `br-tun` 的 `table=22` 查一下多播/泛洪隧道表项——有时两台宿主机之间的单播隧道完全正常，唯独新扩容的那台网络节点 VTEP 还没被 `l2population` 写入计算节点的 `table=22` 列表，导致所有二层广播包（`ff:ff:ff:ff:ff:ff`）发不到 `qdhcp` 手里。

第三类悬案是 `tap5e6f7a8b-12` 缺了别名地址 `169.254.169.254/32`：说明 `dhcp_agent.ini` 里没有打开 `enable_isolated_metadata = true`，后面第二环必然全军覆没。

第四类悬案最容易被忽略——租约续期（T1 / T2）引发的「运行半天后突然失联」：上面的租约时长是 `86400` 秒（`24` 小时），按 RFC 2131 规定，客户端会在租期过半的 `T1`（`43200` 秒，即 `12` 小时）向 `10.10.20.2` 单播续租，如果没回应则在 `T2`（`87.5%`，即 `75600` 秒）发起广播续租。如果 `qdhcp` 服务白天挂了没人监控发现，所有在线老虚机其实并不会立刻断网，直到 `12` 至 `24` 小时后租约到期才集体丢掉 IP 引发雪崩；另外，在克隆带旧租约文件（`/var/lib/dhcp/dhclient.leases`）的虚机重启时，客户机可能会主动申请旧 IP 并遭到服务端回发 `DHCPNAK` 强制重走一遍 DORA，或者在 `arping` 冲突检测里白白卡顿一两秒。

还有一处藏在 BOOTP 报文头里的细微字段也常在特殊镜像里作怪，那就是广播标志位（`Flags: 0x8000` 与 `0x0000`）。当客户机还没把 `10.10.20.15` 正式绑上 `eth0` 时，某些较新的网络驱动要求服务端在 `DHCPOFFER` 里按二层单播直投目标 MAC 并填 `yiaddr`，而部分老旧客户机则会置位 `Broadcast` 标志要求发往 `255.255.255.255:68`；核对 `tcpdump` 里的目的 IP 和 MAC 是否与客户机期待的回复方式一致，往往能解释「服务端已经回包却依然收不到」的最后百分之一疑难杂症。

顺手点出 `leases` 文件里第一列 Unix 时间戳 `1766394723` 的实战价值：它直接记录了这台虚机的租约过期时刻；只要在网络节点拿 `date -d @1766394723` 换算一下并减去租期 `86400` 秒，就能精准还原出这台虚机究竟有没有走完 `DHCPACK`、以及上一次成功续租到底发生在几分几秒——哪怕虚机控制台进不去，也能隔空验明正身。

顺便画一条协议边界：本节讲的端口 `67/68` 与 DORA 流程只适用于 IPv4；如果你的子网启用了 IPv6，地址分配机制可能走的是基于 ICMPv6 `RA`（Router Advertisement）的 SLAAC，或者走 UDP `546/547` 的 DHCPv6（分有状态与无状态），排查命令和选项编码完全是另一套规则。

我把正常 DORA 四步与两类典型截断分支画成了下面这张时序图，抓包时可以直接对着核对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant VM as "虚机 app-01 (fa:16:3e:1a:2b:02)"
    participant OVS as "计算节点 tap + br-int"
    participant DNSM as "网络节点 qdhcp dnsmasq"

    VM->>OVS: "1. DHCPDISCOVER (0.0.0.0:68 -> 255.255.255.255:67)"
    OVS->>DNSM: "经 local_vlan / VXLAN 广播抵达 tap5e6f7a8b-12"
    alt "MAC 尚未写入 static host 文件"
        DNSM--xVM: "记录 no address available，无回复<br/>（客户端指数退避重试）"
    else "MAC 匹配 host 文件"
        DNSM->>VM: "2. DHCPOFFER (Your-IP=10.10.20.15, Opt 26/121)<br/>经 mangle CHECKSUM --checksum-fill"
        opt "若缺 checksum-fill 或被安全组拦"
            VM--xVM: "dhclient 丢弃 bad udp cksum 包，再次重发 DISCOVER"
        end
        VM->>DNSM: "3. DHCPREQUEST (Requested-IP=10.10.20.15)"
        DNSM->>VM: "4. DHCPACK（写入 leases，租期 86400s）"
    end
```

图 2 Neutron `qdhcp` 命名空间下 DHCP DORA 正常四步与两类典型失败分支

需要特别补充一句：虽然 Neutron 默认安全组会自动放行端口的 DHCP 出入向（UDP `67/68`），但在定制精简安全组、或者 `port_security` 异常时，依然可能在计算节点 `br-int` 上就把 `0.0.0.0:68` 的广播包拦死；排查时严格遵循「虚机内 → 计算节点 `tap` → 网络节点 `qdhcp`」逐段抓包，断点立刻无所遁形。

## 揭开 169.254.169.254 的面纱：Metadata 访问路径、两套代理拓扑与 HMAC 签名鉴权

虚机 `app-01` 顺利拿到 `10.10.20.15/24`、默认网关 `10.10.20.1`、MTU `1450` 以及 Option `121` 静态路由之后，第一环就算圆满收工了。

紧接着，启动第二环碰上了一个非常精妙的多租户架构难题：集群里有五百个租户同时跑着彼此隔离、甚至网段全都是 `10.10.20.0/24` 的私有子网，平台到底靠什么让每一台刚刚上电的虚拟机，在不带任何登录凭据、甚至压根没有外网网关的前提下，统一访问同一个固定 IP `169.254.169.254:80`，却只拿得到「属于自己那一份」的公钥和密钥呢？

这里的 `169.254.169.254` 是 RFC 3927 规定的 IPv4 链路本地地址（Link-Local Address），标准路由器绝不会把它转发到公网；而在经典 OpenStack Neutron 里，流量究竟在哪里被接住并送往管理网上的 `nova-metadata-api`，其实存在两套并存的代理拓扑。

第一套拓扑是孤立网络 / DHCP 代理模式：当子网没有接任何三层路由器（或者管理员显式配置了 `force_metadata = true`）并且 `dhcp_agent.ini` 开启了 `enable_isolated_metadata = true` 时，Option `121` 把 `169.254.169.254/32` 指向 `10.10.20.2`，这个地址直接绑在 `qdhcp` 命名空间的 `tap5e6f7a8b-12` 上，里面的 `neutron-ns-metadata-proxy`（底层实际运行的是轻量级 `haproxy` 进程）直接监听 `169.254.169.254:80`。

第二套拓扑是挂路由器模式：当子网已经挂载到虚拟路由器 `qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff` 时，虚机的默认路由本就指向 `qrouter`，请求到达 `qrouter` 后会命中 `PREROUTING` 里的一条 `iptables` NAT `REDIRECT` 规则，被原地重定向到监听在 `9697` 端口的 `haproxy` 代理。

顺带提一句历史演进与容器化陷阱：早年 OpenStack 曾直接在每个 `qdhcp` 和 `qrouter` 命名空间里拉起一个独立的 Python `neutron-ns-metadata-proxy` 进程，单进程动辄吃掉 `30` 至 `50 MiB` 内存，几百个租户网络光闲置就能白白吞噬十几 GB 内存；后来上游改用轻量级 `haproxy` 替掉了 Python 代理，内存开销和并发延迟都大幅下降。不过，在 Kolla-Ansible 这类把 `dhcp-agent`、`l3-agent` 和 `metadata-agent` 拆进不同容器的现代部署里，宿主机上的 `/var/lib/neutron/` 必须以共享挂载方式挂进全部三个容器——如果 `metadata-agent` 容器重启后重建了 Unix Socket 文件（换了新的 inode），而某个老 `haproxy` 进程仍攥着旧 inode，虚机访问元数据就会瞬间满屏 `HTTP 503`，表面看两个容器明明全都 `Up`。下面两条命令能让你十秒内抓出这种 inode 错位现场：

```bash
$ stat -c '%i %n' /var/lib/neutron/metadata_proxy
40265812 /var/lib/neutron/metadata_proxy

$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 ls -l /proc/19518/fd | grep metadata_proxy
lrwx------ 1 root root 64 Dec 21 09:10 9 -> /var/lib/neutron/metadata_proxy (deleted)
```

看一眼末尾括号里的 `(deleted)`，证据确凿得无话可说：旧 `haproxy`（PID `19518`）手里握着的文件描述符依然指向已经被 `metadata-agent` 重启替换掉的旧 Socket，此时只需平滑重建对应代理进程或统一检查容器卷挂载传播属性，服务就会立刻恢复。

还有一个排查 `HTTP 500` 与 `HTTP 403` 时经常混为一谈的认证边界：`metadata_proxy_shared_secret` 漂移导致的是 `nova-metadata-api` 直接拒绝请求并返回 `HTTP 403 Forbidden`（日志落在 `nova-metadata-api.log` 里）；而 `neutron-metadata-agent` 自身用来向 Neutron API 反查 `port -> instance_id` 的 Keystone 服务账号密码过期、或者 `nova_metadata_host` / `nova_metadata_port` / `endpoint_type` 写错，则在 `neutron-metadata-agent.log` 里报出 `401 Unauthorized` 或连接拒绝，最终反馈给虚机的往往是 `HTTP 500 Internal Server Error`。把「Agent 查 Neutron 的 Keystone 认证」和「Agent 调 Nova 的 HMAC 签名」拆成两段核对，能省去至少一半无效翻日志的时间。

还有一个在开启 DVR（分布式虚拟路由）后极容易跑错地方的拓扑差异：绑定在 DVR 路由器上的子网，每台计算节点本地的 `qrouter-*` 都会就近拉起自己的 `haproxy` 并连向**本台计算节点**上的 `neutron-metadata-agent`；因此，一旦集群里只有某一台计算节点 `compute-07` 的 `metadata_proxy_shared_secret` 没同步好，表现出来的故障就是「全国大部分虚机都正常，偏偏落在 `compute-07` 上的新建虚机拿不到公钥」——按传统集中式经验只去网络节点查日志，查到下班也找不到原因。

我们可以用下面这两条命令同时验证这两套拓扑在命名空间里的真实落地状态：

```bash
# 孤立网络 qdhcp：haproxy 直接绑定 169.254.169.254:80
$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 ss -tlnp | grep 169.254
LISTEN 0      128    169.254.169.254:80       0.0.0.0:*    users:(("haproxy",pid=19518,fd=6))

# 挂路由器 qrouter：PREROUTING 把去往 169.254.169.254:80 的包重定向到本地 9697 端口
$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff iptables -t nat -S | grep 169.254
-A neutron-l3-agent-PREROUTING -d 169.254.169.254/32 -i qr-+ -p tcp -m tcp --dport 80 -j REDIRECT --to-ports 9697
```

不管数据包进了 `qdhcp` 还是 `qrouter`，`haproxy` 接住它之后立刻面临一个隔绝难题：这两座命名空间都孤立在租户网络平面里，根本连不上管理网上的 `nova-metadata-api`（`:8775`）。Neutron 在这里用了一招非常经典的 Linux 进程跨界技巧——Unix Domain Socket（默认位于宿主机 `/var/lib/neutron/metadata_proxy`）。它不受 Network Namespace 隔离，只受文件系统权限约束，让运行在租户命名空间里的 `haproxy` 能直接把 HTTP 请求递交到运行在宿主机根命名空间里的 `neutron-metadata-agent`。

我把从虚机发出 `curl http://169.254.169.254/openstack/latest/meta_data.json` 到 `nova-metadata-api` 返回响应的五跳数据与认证头注入流程画成了下面这张结构图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    VM["虚机 app-01<br/>src=10.10.20.15<br/>GET /openstack/latest/meta_data.json"] -->|"HTTP :80"| HAP["qdhcp/qrouter 内 HAProxy<br/>追加 X-Forwarded-For: 10.10.20.15<br/>与 X-Neutron-Network-ID"]
    HAP -->|"Unix Domain Socket<br/>/var/lib/neutron/metadata_proxy"| MA["宿主机 neutron-metadata-agent<br/>查 Neutron API 解析<br/>(network_id, IP) -> instance_id"]
    MA -->|"HTTP :8775<br/>附带 X-Instance-ID / X-Tenant-ID<br/>与 HMAC-SHA256 签名头"| NOVA["nova-metadata-api<br/>校验 shared_secret 签名"]
    NOVA --> DB[("Nova DB<br/>读取实例创建期元数据快照")]

    classDef vm fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef proxy fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef auth fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class VM vm
    class HAP,MA proxy
    class NOVA auth
    class DB store
```

图 3 虚机访问 `169.254.169.254` 的五跳元数据代理与跨命名空间鉴权链

我们直接查看宿主机上生成的 HAProxy 配置文件和正在运行的代理参数，就能看到刚才图里画的每一条转发规则：

```bash
$ cat /var/lib/neutron/ns-metadata-proxy/a1b2c3d4-5566-4788-99aa-bbccddeeff00.conf | grep -E "bind|X-Neutron|forwardfor|server "
    bind 169.254.169.254:80
    http-request add-header X-Neutron-Network-ID a1b2c3d4-5566-4788-99aa-bbccddeeff00
    option forwardfor
    server metadata /var/lib/neutron/metadata_proxy
```

读懂这四行配置，你马上就能看穿多租户元数据鉴权的三道防线——以及为什么哪怕任何一环松动都会变成严重安全漏洞。

第一道防线在租户网卡侧：虚机 `app-01` 就算自己手动往 HTTP 请求里塞一条伪造的 `X-Forwarded-For: 10.10.20.12` 试图偷看隔壁虚机的 SSH 公钥也无济于事，因为 `option forwardfor` 是在末尾追加真实的三层源 IP（`10.10.20.15`）供 Agent 读取最后一个可信地址（即从右向左取最末端追加的客户端来源，忽略客户端前置伪造值），而底层 Neutron Port Security 防欺骗流表死死锁住了 `app-01` 发出的 IP 包源地址必须是 `10.10.20.15`。

顺带还要交代一下 `haproxy` 代理进程本身的高可用托管机制：在网络节点上，`neutron-dhcp-agent` 和 `neutron-l3-agent` 会通过内置的 `ProcessMonitor` 周期性巡检各个命名空间里拉起的 `haproxy` 与 `dnsmasq` 进程存活状态。要是某个 `haproxy` 意外被 OOM 杀掉或者遭人工误杀，`ProcessMonitor` 通常需要等到下一个监控周期（默认 `60` 秒）才会把它重新拉起来——这段短暂的真空期内，所有新开机访问 `169.254.169.254` 的虚机都会直接撞上 `Connection refused`，因此日常千万别在排查时随手 `kill` 命名空间里的代理进程。

第二道防线在 `neutron-metadata-agent`：为了分辨重叠网段里同样叫 `10.10.20.15` 的两台不同租户虚机，Agent 必须把 `X-Neutron-Network-ID`（挂路由器模式下则是 `X-Neutron-Router-ID`）和客户端真实源 IP 组合起来去查 Neutron 控制面端口表，反查出唯一的 `device_id`（即 `instance_id`）和 `project_id`。这里顺便藏着一个经典踩坑场景：如果某台虚机访问 `169.254.169.254` 的流量在到达代理之前先被某台自建网关或错误的 `iptables` 规则做了 SNAT，`X-Forwarded-For` 就会变成网关 IP 而非虚机固定 IP，Agent 反查不到对应端口就会直接吐出 `HTTP 404 Not Found`。

第三道防线则是决定生死的密码学签名校验：`neutron-metadata-agent` 在向管理网 `nova-metadata-api`（`:8775`）发起请求前，会用双方预共享的 `metadata_proxy_shared_secret` 对 `instance_id` 做一次 `HMAC-SHA256` 签名（逻辑等价于下面这段 Python 片段），填进 `X-Instance-ID-Signature` 请求头；`nova-metadata-api` 收到后用同一把密钥重算并做常量时间比对：

```python
import hmac, hashlib

# neutron-metadata-agent 侧签发（镜像 nova/api/metadata/handler.py 校验逻辑）
def sign_instance_id(shared_secret: str, instance_id: str) -> str:
    return hmac.new(
        shared_secret.encode("utf-8"),
        instance_id.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()

# nova-metadata-api 侧使用 hmac.compare_digest 防时序攻击，不匹配即返回 HTTP 403
```

**一旦滚动升级或配置漂移导致某台网络节点的 `metadata_proxy_shared_secret` 与控制节点不一致，所有经过该节点的虚机都会集体收到 `HTTP 403 Forbidden`；反过来，若贪图省事关闭签名校验或把 `:8775` 暴露给业务网，任何虚机都能伪造 `X-Instance-ID` 横向拖走全云其他租户的敏感元数据。**

当请求成功通过三道防线后，`nova-metadata-api` 会返回类似下面这样的 OpenStack 原生版本 JSON（注意它同时也提供 EC2 兼容路径 `/latest/meta-data/instance-id`）：

```json
{
  "uuid": "e4f5a6b7-8899-4011-a2b3-c4d5e6f70819",
  "hostname": "app-01.novalocal",
  "project_id": "99887766-5544-4322-a100-ffeeddccbbaa",
  "availability_zone": "az1",
  "public_keys": { "ops-key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI..." }
}
```

在排障现场，当你从虚机内部执行 `curl -sv --max-time 5 http://169.254.169.254/openstack/latest/meta_data.json` 时，不同的报错形态与 HTTP 状态码各自精准指向不同的断裂跳数，我把它们整理成了下面这张速查表。

| `curl` 观察到的现象 / HTTP 状态码 | 断点所在跳数 | 首选排查日志与配置核对 | 常见真实根因 |
| :--- | :--- | :--- | :--- |
| `Network is unreachable` / `connect timed out` | 虚机路由或 `qdhcp`/`qrouter` 入口 | 查虚机 `ip route get 169.254.169.254`；查 `qdhcp` IP 与 `ss -tlnp` | 缺 Option `121` 路由、`enable_isolated_metadata` 未开、`haproxy` 未启动或被安全组拦截 |
| `HTTP 403 Forbidden` | `neutron-metadata-agent` → `nova-metadata-api` | 查 `nova-metadata-api.log` 搜索 `does not match the expected value` | 两端 `metadata_proxy_shared_secret` 不一致 |
| `HTTP 404 Not Found` | `neutron-metadata-agent` 反查端口 | 查 `neutron-metadata-agent.log` 的 `Cannot find instance` | 端口未绑 `device_id`，或请求先经过 SNAT 改写了源 IP 导致反查落空 |
| `HTTP 500 Internal Server Error` | `neutron-metadata-agent` 或 `nova-metadata-api` 内部 | 查两组件异常堆栈及 Keystone / MariaDB 连通性 | Agent 认证凭据过期（`401`）、数据库抖动或元数据序列化异常 |
| `HTTP 502/503/504` | HAProxy → Unix Socket → Agent | 查 `metadata_backlog`、`metadata_workers` 与进程状态 | `neutron-metadata-agent` 崩溃卡死，或批量开机打满队列与数据库连接 |

在语义与安全边界上，还有三条提醒必须时刻绷紧。第一，元数据返回的是实例创建期的静态快照（运行期间修改安全组、绑定新 IP 或改控制面名字并不会自动同步回老快照），绝不要把 `169.254.169.254` 当成实时状态监控源。

第二，如果虚机里的 Web 应用存在 SSRF（服务端请求伪造）漏洞，攻击者就可以借应用进程之手请求本机的 `http://169.254.169.254/` 窃取 `user-data` 里遗留的明文密码或初始化令牌，因此在工程实践里应避免把长期有效的核心密钥明文塞进 `user-data`（公有云如 AWS IMDSv2 还引入了必须先 `PUT /latest/api/token` 拿短期令牌并限制 IP 跳数为 `1` 的防护机制来缓解 SSRF 风险）。

第三，千万别忘了企业内网镜像里常见的全局环境变量陷阱——`http_proxy` 与 `no_proxy`。一旦镜像模板或者业务容器里配了 `http_proxy=http://proxy.corp.local:3128`，却漏掉了把 `169.254.169.254` 写进 `no_proxy`，虚机内 `curl` 或 `cloud-init` 就会把元数据请求傻乎乎地发给办公网代理服务器，结果代理返回 `502` 或 `403`，让你在 `qdhcp` 和 `metadata-agent` 里翻遍日志却连一条请求记录都看不到。

另外再补一条 OpenStack API 路径差异说明：`nova-metadata-api` 除了兼容 AWS EC2 风格的 `/latest/meta-data/*` 之外，还提供带日期版本号的 OpenStack 原生路径（如 `/openstack/latest/meta_data.json`、`/openstack/latest/network_data.json` 与 `/openstack/latest/vendor_data2.json`）。对于带 VLAN 子接口、多网卡绑定（bond）或者禁用 DHCP 的静态 IP 虚机，单靠 DHCP 选项压根下发不了完整拓扑，真正喂给 `cloud-init` 写网卡配置的就是这份 `network_data.json`；而在并发访问高峰下，如果 `neutron-metadata-agent` 没有开启 `oslo_cache` Memcached 缓存，同一台虚机启动时连发 `6` 到 `12` 个子路径请求会每次都重复回查 Neutron API 与数据库，把性能放大成十倍压力。

## 读懂 cloud-init 的四阶段状态机：日志分层、幂等频率与 ConfigDrive 替代边界

前两环顺利交棒后，虚机 `app-01` 终于把 `meta_data.json`、`user_data` 和 `vendor_data` 完整拿进了内存，接下来便轮到第三环 `cloud-init` 接管执行。

不少工程师排查 `cloud-init` 时喜欢一头扎进几千行的 `/var/log/cloud-init.log` 里从头盲翻，结果越看越晕。其实，你只要先记住 `cloud-init` 由 `systemd` 驱动的四个启动阶段，就能立刻判断报错到底跟网络有没有关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    GEN["Generator 阶段<br/>判断镜像是否启用 cloud-init"] --> LOCAL["1. Local 阶段<br/>cloud-init-local.service<br/>无网络：读本地数据源 ConfigDrive<br/>写入网卡配置（Netplan/ifcfg）"]
    LOCAL --> NET["2. Network 阶段<br/>cloud-init.service<br/>依赖 DHCP 就绪：探测 OpenStack<br/>请求 169.254.169.254 拉元数据"]
    NET --> CFG["3. Config 阶段<br/>cloud-config.service<br/>写主机名、建用户、注入 SSH 公钥<br/>执行 cloud-config 声明"]
    CFG --> FIN["4. Final 阶段<br/>cloud-final.service<br/>执行用户脚本 user-data<br/>生成 sem 信号标记并写 result.json"]

    classDef s fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef net fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef endn fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class GEN,LOCAL,CFG s
    class NET net
    class FIN endn
```

图 4 `cloud-init` 基于 systemd 的四阶段启动状态机与依赖关系

如上图所示，真正依赖 DHCP 与 `169.254.169.254` 的是第 2 个 `Network` 阶段；一旦跨进 `Config` 和 `Final` 阶段，元数据其实早已经缓存到了本地磁盘 `/var/lib/cloud/instance/` 目录下，此时再报错就应该查脚本、软件源或系统依赖，别再往 `qdhcp` 上浪费时间。

另外，镜像里的 `/etc/cloud/cloud.cfg.d/` 配置项 `datasource_list`（例如 `[ ConfigDrive, OpenStack, Ec2, None ]`）决定了 `cloud-init` 开机时按什么顺序挨个试探数据源。如果某个通用镜像里不小心把不相关的 `Ec2`、`GCE` 或 `Azure` 数据源都留在了列表前面，每次开机哪怕 OpenStack 元数据很健康，也会额外白白浪费几十秒的探测超时。

登录一台启动异常或者开机极慢的虚机后，最有效的诊断组合是先跑下面两条原生命令，再按需翻日志：

```bash
$ cloud-init status --long
status: error
boot_status_code: enabled-by-generator
last_update: Mon, 21 Dec 2026 09:14:05 +0000
detail: DataSourceOpenStack [net,ver=2]
errors:
	- ('scripts-user', ProcessExecutionError("Unexpected error while running command.\nCommand: ['/var/lib/cloud/instance/scripts/part-001']\nExit code: 1"))
recoverable_errors: {}

$ cloud-init analyze show | head -n 16
-- Boot Record 01 --
Starting stage: init-local
|`->no cache found @00.01200s +00.00200s
|`->found local data from DataSourceNone @00.01800s +00.00300s
Finished stage: (init-local) 00.28100 seconds

Starting stage: init-network
|`->restored from cache with run check: DataSourceNone @01.10200s +00.00100s
|`->setting up datasource @01.21000s +00.00400s
|`->reading and applying user-data @121.48200s +00.01500s
Finished stage: (init-network) 122.04500 seconds
```

把这两段输出盯仔细，它们各自用极少的字符直接把你送到了病根旁边。

第一段 `cloud-init status --long` 显示 `detail: DataSourceOpenStack [net,ver=2]`，这等于直接宣布前两环已经全通，而报错发生在 `Final` 阶段的 `scripts-user` 脚本（`part-001` 退出码 `1`）；此时你必须去读 `/var/log/cloud-init-output.log` 看用户脚本打印的标准输出与报错信息，而不是去 `/var/log/cloud-init.log` 翻框架调度日志。

第二段 `cloud-init analyze show` 则是专治「虚机开机好慢」的透视镜：`init-local` 才用了 `0.28` 秒，但 `init-network` 在 `setting up datasource` 到 `reading and applying user-data` 之间硬生生停顿了整整 `120` 秒。如果你要把初始化结果接进自动化交付流水线或金丝雀拨测程序里，其实不用正则硬抠终端文本，直接读取 `cloud-init` 自动写入内存文件系统的 `/run/cloud-init/status.json` 与 `/run/cloud-init/result.json` 会稳妥得多——里面以结构化字段精准列出了四个阶段各自是否出现 `errors` 以及最终数据源名称。我们接着在 `/var/log/cloud-init.log` 里一搜，就能抓到这 `120` 秒究竟消耗在哪里：

```bash
$ grep -E "DataSourceOpenStack|169.254.169.254|max_wait|failed" /var/log/cloud-init.log | tail -n 3
2026-12-21 09:12:04,512 - url_helper.py[WARNING]: Calling 'http://169.254.169.254/openstack/latest/meta_data.json' failed [0/120s]: request error [HTTPConnectionPool(host='169.254.169.254', port=80): Max retries exceeded (Caused by ConnectTimeoutError)]
2026-12-21 09:14:04,520 - DataSourceOpenStack.py[WARNING]: Giving up on OpenStack metadata service after 120s
```

看到了吗？`url_helper.py` 忠实地顶着超时反复重试 `169.254.169.254`，一直等到耗尽 `120` 秒 `max_wait` 才无奈放弃——这正是为什么很多用户在控制面里看虚机早已 `ACTIVE`，等它真正跑完初始化却足足花了两分钟。

除了日志分工和超时配置，提交 `user-data` 时的文件格式头同样是一颗常踩的暗雷：`cloud-init` 靠首行魔数（Magic Header）来决定怎么解析内容——`#cloud-config` 开头代表声明式 YAML 模块配置，`#!/bin/bash` 开头代表交给 `scripts-user` 直接运行的 Shell 脚本，如果既想写 YAML 配置又想执行自定义脚本，则必须打包成 MIME multipart 格式。很多工程师在 API 里传了一段标准 YAML 却漏掉了最顶上的 `#cloud-config`，或者多打了一个缩进空格，结果 `cloud-init` 压根不报错，只在日志里轻轻记一句 `Unhandled non-multipart`，整份配置就这样人间蒸发了。下面是一段规范且自包含的 `#cloud-config` 最小样例，你可以重点对照首行魔数、用户公钥和 `runcmd` 顺序：

```yaml
#cloud-config
hostname: app-01
preserve_hostname: true
ssh_authorized_keys:
  - ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyForOps app-ops
runcmd:
  - [ sh, -c, "echo ready > /var/tmp/app-boot.flag" ]
```

这段配置在 `Config` 阶段写入主机名并注入公钥（因为加上了 `preserve_hostname: true`，后续重启也不会再被重置），再在 `Final` 阶段的 `runcmd` 里执行启动标记命令；要注意，如果你在 `runcmd` 里直接塞进长耗时下载或需要外网源的装包命令，不仅会拖长业务就绪时间，一旦遇到无外网网关的隔离环境还会让整个 `cloud-final.service` 标红报错。

此外，在真实生产交付里，你还会反复碰到 `cloud-init` 自动渲染网络配置文件（Ubuntu 的 `/etc/netplan/50-cloud-init.yaml`、RHEL/CentOS 的 `/etc/sysconfig/network-scripts/ifcfg-eth0`）与人工改动冲突的问题：运维手动改好了静态 IP、DNS 或 MTU，第二天虚机重启，`cloud-init` 跑完 `init-local` 顺手又把它覆盖回创建时的老配置。要想把网络管理权彻底收回 Guest OS 手工控制，标准做法是在 `/etc/cloud/cloud.cfg.d/99-disable-network-config.cfg` 里显式写入 `network: {config: disabled}`；同样地，如果磁盘扩容后发现根分区跟着自动撑大了或者没撑大，那也是 `Config`/`Final` 阶段的 `growpart` 与 `resizefs` 模块在起作用，它们与 SSH 主机密钥重生成（`ssh_genkeytypes`）都受同一套 `sem/` 频率机制管控。

还有两类让人摸不着头脑的 Guest OS 内部冲突也值得提前备忘。第一类是 DNS 覆盖：例如 `systemd-resolved` 与 `NetworkManager` 同时管理 `/etc/resolv.conf`，重启后手动追加的内网 DNS 记录消失；第二类则是安全策略默认锁门：即便 Metadata 全部返回了 `200 OK`，要是镜像默认开启了 `disable_root: true` 或 `ssh_pwauth: false`，而用户偏偏拿着 `root` 账号和密码试图登录，收到的依然是刺眼的 `Permission denied (publickey)`。

除了日志分工之外，`cloud-init` 还有一个让老工程师也经常栽跟头的机制：模块执行频率（Frequency）和信号量标记（Semaphore）。

我们可以直接看一眼 `/var/lib/cloud/instances/e4f5a6b7-8899-4011-a2b3-c4d5e6f70819/` 目录里留下的运行时痕迹：

```bash
$ ls -la /var/lib/cloud/instances/e4f5a6b7-8899-4011-a2b3-c4d5e6f70819/ /var/lib/cloud/instances/e4f5a6b7-8899-4011-a2b3-c4d5e6f70819/sem/
/var/lib/cloud/instances/e4f5a6b7-8899-4011-a2b3-c4d5e6f70819/:
boot-finished  cloud-config.txt  datasource  obj.pkl  user-data.txt  vendor-data.txt  sem/

/var/lib/cloud/instances/e4f5a6b7-8899-4011-a2b3-c4d5e6f70819/sem/:
config_scripts_user  config_set_hostname  config_ssh
```

目录里的 `obj.pkl` 缓存着首次抓回来的数据源对象，而 `sem/` 下的信号量文件精确控制着每个模块的幂等频率：

- `per-once`（全局仅运行一次）：标记文件放在 `/var/lib/cloud/sem/` 下，即使更换了实例 ID 也不再重复执行；
- `per-instance`（每台实例仅运行一次，像 `config_scripts_user` 用户脚本和 `config_ssh` 均属此类）：只要 `sem/config_scripts_user` 已经落进目录，哪怕上一次脚本中途退出报错、或者你后来改了 `user-data`，单纯重启 `cloud-init` 服务也会直接跳过不跑；
- `per-always`（每次系统重启都会执行）：如部分网络检查与状态报告模块。

所以，在测试环境修好了元数据服务、想要强制重跑一遍 `cloud-init` 验证结果时，只敲 `systemctl restart cloud-init` 是不会生效的，必须先执行 `cloud-init clean --logs` 清理缓存与信号量标记再重启或重跑阶段（如果只想在排查时单独复测 `Final` 阶段里的用户脚本而不想惊动磁盘和网卡配置，也可以配合清除单个 `sem/config_scripts_user` 标记后执行 `cloud-init modules --mode=final`）。但线上业务机千万慎用全量 `clean`，因为它可能会重新调整磁盘、重置 SSH 主机密钥甚至覆盖已经被人工改动过的 `/etc/hostname`——顺带一提，如果发现每次重启主机名都被还原回创建期名称，检查 `cloud.cfg` 里的 `preserve_hostname: true` 是否被设成了 `false`。

这一机制顺手引出了制作公有/私有云「黄金基础镜像」时最致命的一条铁律：从一台已经跑起来并定制完软件的虚机直接拍快照做模板之前，**务必先执行 `cloud-init clean --seed --logs` 并清空 `/etc/machine-id` 与旧的 SSH 主机密钥**。如果忘了做这一步，快照里就死死留着母机的 `instance-id`、`obj.pkl` 缓存和 `sem/config_scripts_user` 标记，随后由这张模板克隆出来的每一台新虚机不仅可能跳过全部 `user-data` 注入，还会撞上完全相同的 SSH 主机指纹和 DHCPv6/DHCP DUID 客户端标识。

还需要交代两套在生产架构选型中经常拿来和经典 `qdhcp` + `169.254.169.254` 对照的重要路线边界。

第一套是 `ConfigDrive`（配置驱动盘）：如果某些物理隔离、严禁在二层跑 DHCP 代理，或者对开机首包极度敏感的环境不愿依赖网络元数据服务，创建虚机时可以打开 `config_drive = true`，由 Nova 直接生成一块只读 ISO9660/vfat 小磁盘（卷标 `config-2`）挂载进虚机；`cloud-init` 在无需网络的 `Local` 阶段挂载它（比如 `mount -o ro /dev/sr0 /mnt` 后即可直接读取下面的目录布局），彻底斩断了元数据网络依赖。

```bash
$ ls -R /mnt/openstack/latest/
/mnt/openstack/latest/:
meta_data.json  network_data.json  user_data  vendor_data2.json
```

可以看到，配置驱动盘里的 JSON 文件结构和网络 Metadata 服务返回的内容一模一样，但它依然是创建期静态快照（改了 `user-data` 或密钥必须重建或重新挂载），而且每台虚机多出的这块虚拟盘在部分跨宿主机热迁移路径上（尤其是早年未放共享存储的 `iso9660` 格式）会增加额外约束。

第二套则是 ML2/OVN 原生架构（我们将在 [[云原生/云网络数据面与故障定位/07 OVN——NB-SB 数据库、逻辑流到实际转发|07 OVN]] 中完整展开）：经典 Neutron ML2/OVS 把 DHCP 与 Metadata 都堆在少数几台网络节点的 `qdhcp`、`qrouter` 命名空间里，一旦并发飙升或网络节点宕机就会牵连整批新虚机；而 OVN 直接在北向数据库 `DHCP_Options` 表里声明子网网关、MTU 与 Option `121` 等属性，由每台计算节点本地的 `ovn-controller` 用 OpenFlow `put_dhcp_opts` 动作直接代答 DHCP 请求——广播包甚至连宿主机网卡都不需要离开；同时在每台承载着对应网络虚机的计算节点上，由 `ovn-metadata-agent` 拉起轻量的 `ovnmeta-<network-uuid>` 命名空间就近代理元数据，把故障半径大幅收缩到了单台计算节点。当然，随之而来的代价是排障命令从 `dnsmasq` 文件切换到了 `ovn-nbctl list dhcp_options` 与 `ovnmeta-*` 核验。

## 启动异常的三段式实战排查：从批量超时、403 签名错配到单台脚本报错

前面三章拆散了所有齿轮，现在我们把它们重新拧成一套在生产值班室里拿到工单就能立刻执行的「三段式反向排查实战线」，顺手走完三类最具代表性的真实事故。

先看下面这张贯穿共享故障域与单机故障域的分诊决策树。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["报障：虚机启动异常<br/>（主机名默认 / 公钥失效 / 脚本未跑）"] --> D{"影响面：多台新建同时挂，<br/>还是仅单台异常？"}
    D -->|"多台新建同时挂<br/>（老虚机正常）"| SHARED["锁定共享启动服务<br/>（严禁盲目重建虚机）"]
    D -->|"仅单台异常"| SINGLE["先查该虚机 Port/SG/镜像差异<br/>与 cloud-init status --long"]
    SHARED --> Q1{"虚机有正确 IP、MTU<br/>与 169.254.169.254 路由吗？"}
    Q1 -->|"否"| F1["回溯第一环 qdhcp<br/>抓 DORA + 查 host/opts/mangle<br/>与 dnsmasq no address available"]
    Q1 -->|"是"| Q2{"curl 169.254.169.254<br/>返回 HTTP 200 吗？"}
    Q2 -->|"超时 / 不可达"| F2["查 qdhcp/qrouter haproxy 监听<br/>Unix Socket 与安全组/路径"]
    Q2 -->|"403 / 404 / 50x"| F3["查 metadata-agent 与 nova-metadata-api<br/>比对 shared_secret 与并发队列"]
    Q2 -->|"200 且内容正确"| F4["回到虚机查 cloud-init 阶段<br/>看 output.log 脚本退出码与依赖"]
    SINGLE --> Q1

    classDef q fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef shared fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S,D,Q1,Q2 q
    class SHARED,SINGLE shared
    class F1,F2,F3,F4 fix
```

图 5 虚机启动异常的三段式反向定位与共享/单机故障域分流树

如上图所示，我们直接跟着四个极具代表性的现场案例走完一整套标准排查流程。

场景一：扩容网络节点后的 `HTTP 403` 签名错配。某天上午刚给集群扩容了一台新网络节点并迁移了部分租户网络，几分钟后业务流水线告警——新创建的十几台虚机全部报「SSH 公钥登不进去」，但平台里已经运行的老虚机完全正常，而且新虚机从 VNC 控制台看已经拿到了 `10.10.20.15` 且能 ping 通网关。

第一步，听到「多台新建挂、老虚机正常」，立刻锁定共享启动服务，并且第一时间劝住业务方不要盲目删掉重开——根因没修好，重建一百台照样失败一百台，还把现场证据和 IP 分配记录全搅乱了。

第二步，通过 VNC 控制台登录其中一台异常虚机 `app-01`，依次验证输入端 DHCP 路由与 Metadata HTTP 响应：

```bash
$ ip route show
default via 10.10.20.1 dev eth0 proto dhcp metric 100
10.10.20.0/24 dev eth0 proto kernel scope link src 10.10.20.15 metric 100
169.254.169.254 via 10.10.20.2 dev eth0 proto dhcp metric 100

$ curl -sv --max-time 5 http://169.254.169.254/openstack/latest/meta_data.json
*   Trying 169.254.169.254:80...
* Connected to 169.254.169.254 (169.254.169.254) port 80 (#0)
> GET /openstack/latest/meta_data.json HTTP/1.1
< HTTP/1.1 403 Forbidden
```

十秒之内，第一环 DHCP 就被彻底洗清了——`169.254.169.254 via 10.10.20.2` 和默认路由都在，连 TCP 三次握手都建起来了；真正的断点直接暴露在了 `< HTTP/1.1 403 Forbidden` 上。反过来，如果 `ip route show` 里压根看不到 `169.254.169.254` 这条静态路由，也别急着怪网络节点，顺手看一眼虚机里的 `/var/lib/dhcp/dhclient.eth0.leases`（或 NetworkManager 租约记录）里有没有原样收到 `option rfc3442-classless-static-routes`：收到了却没写进路由表，说明锅在 Guest OS 客户端解析脚本；压根没收到，才说明锅在网络节点 `opts` 文件或 `dnsmasq`。

第三步，我们顺着 `403` 登上控制节点查 `nova-metadata-api.log`，再对比新网络节点的 `/etc/neutron/metadata_agent.ini`，一行日志就彻底结案：

```bash
$ grep -i "signature\|metadata" /var/log/nova/nova-metadata-api.log | tail -n 2
2026-12-21 09:12:04.118 WARNING nova.api.metadata.handler [-] X-Instance-ID-Signature: f9a2... does not match the expected value.

$ grep metadata_proxy_shared_secret /etc/neutron/metadata_agent.ini
metadata_proxy_shared_secret = <REDACTED_WRONG_VALUE>
```

原来新扩容节点模板漏同步了一项变量，导致 `metadata_proxy_shared_secret` 和控制节点 `nova.conf` 对不上；所有被调度到这台新网络节点 `qdhcp` 上的新建租户网络全部撞上了 `403`，而 `cloud-init` 忠实重试超时后放弃注入公钥，把纯粹的签名错配伪装成了「SSH 登录故障」。在运维群里比对密钥一致性时，切记用 `sha256sum` 摘要而不是直接把明文密码粘进工单；修正密钥并平滑重启 `neutron-metadata-agent` 后，新虚机立刻恢复 `HTTP 200 OK`。

场景二：批量创建 `200` 台虚机时的共享元数据并发雪崩。平时单台开机请求一趟 `169.254.169.254` 只要 `30` 毫秒，可当自动化编排在同一个五秒窗口里一口气拉起 `200` 台虚机时，按每台开机拉取 `8` 个元数据子路径计算，瞬间就会产生 `1600` 次 HTTP 请求（峰值超过 `320 req/s`），把网络节点默认偏小的 `metadata_workers`、`metadata_backlog` 以及下游 `nova-metadata-api` 工作进程与 MariaDB 连接池同时排满。

此时 `neutron-metadata-agent.log` 和 HAProxy 端会冒出大量超时与队列拒接，虚机里看到的是 `HTTP 502/504`，紧接着 `cloud-init` 又开始指数重试制造重试风暴——治理手段同样不是重启虚机，而是合理调大 `metadata_workers`、`metadata_backlog` 和 `nova_metadata_workers`，为端口反查启用 `oslo_cache` Memcached/Redis 缓存（例如设置合理的 `expiration_time` 把重复子请求挡在 DB 外面），并在自动化交付编排器里加设分批创建节流阈值。

场景三：仅单台异常的 `cloud-init` 脚本依赖失败。假设平台其余 `199` 台虚机都正常，偏偏 `app-01` 的业务探针始终不通过且 `/var/lib/cloud/instance/boot-finished` 迟迟不出现；我们跳过 DHCP 与 Metadata，直接在 `app-01` 查 `/var/log/cloud-init-output.log`，发现它的 `user-data` 脚本一上来就跑 `apt-get update && apt-get install -y nginx`，因为子网没有挂外部 SNAT 网关、镜像配了错误的 `http_proxy` 或者 Option `6` DNS 写错，导致 `apt-get` 卡死超时退出码 `100`——此时修的是 `user-data` 的镜像预装依赖或 DNS/出口网关，而不是去怀疑平台初始化引擎。

场景四：镜像模板忘了清理导致的克隆虚机「跳过初始化」。某次交付新镜像后，无论创建多少台虚机，抓包验证 DORA 四步一秒完成、`curl 169.254.169.254` 也稳定返回 `HTTP 200 OK`，可新虚机的 `user-data` 就是不执行且所有虚机的主机名和 SSH 指纹全都一模一样——进机器 `ls -la /var/lib/cloud/instances/` 一看，里面赫然躺着几天前那台母机的实例目录和 `sem/config_scripts_user`，这正是做快照前忘了执行 `cloud-init clean --seed --logs` 留下的典型后遗症。

为了让你把日常值班与容量核对收拢成可执行的标准动作，我把三环的核心入口、预期信号和长期监控基线汇总进了下面这张总表。

| 启动症状 | 首要怀疑环节 | 最小核验命令 | 预期健康信号 | 常见根因与治理方向 |
| :--- | :--- | :--- | :--- | :--- |
| 完全无 IP 或开机卡数十秒 | DHCP（`qdhcp` / `dnsmasq`） | `tcpdump -i tap... 'udp port 67 or 68'`；`iptables -t mangle -S` | 四步 DORA 在 `1` 秒内完成且含 `--checksum-fill` | `host` 文件同步滞后、缺校验和补算、双 Agent 竞态或安全组拦截 |
| 有 IP 但大包断或无默认路由 | DHCP Option 下发 | `ip addr show`、`ip route show` 与 `cat .../opts` | 网卡 `MTU 1450`，含 `default` 与 `169.254.169.254/32` | Option `26` 未下发、Option `121` 漏带 `0.0.0.0/0` 或客户端不解析 |
| 有网络但主机名与公钥均未生效 | Metadata 代理与鉴权 | `curl -sv --max-time 5 http://169.254.169.254/...` | 返回 `HTTP 200 OK` 且 UUID 与本实例一致 | `haproxy` 未起、Unix Socket 阻塞、`shared_secret` 错配或并发 `504` |
| 元数据 `200` 但部分脚本失效 | `cloud-init` `Config`/`Final` | `cloud-init status --long` 与 `/var/log/cloud-init-output.log` | `status: done`，`errors` 为空 | 用户脚本报错、镜像缺命令、缺外网 DNS 或与其他配置服务冲突 |
| 改完元数据后重启服务无变化 | `cloud-init` 幂等标记 | `ls /var/lib/cloud/instances/*/sem/` | 理解 `per-instance` 仅首轮运行 | 元数据属创建期快照；测试重跑须先清理缓存标记而非盲重启 |

在长期运维上，建议把三组早于工单爆发的轻量监控挂进采集体系，并在每次新节点上线扩容前先跑一遍预检与金丝雀探针虚机。比如下面这组只读预检命令，就适合直接嵌进网络节点或 DVR 计算节点扩容后的上线验收清单里——它不打印任何明文密钥，却能在十秒内同时核验密钥摘要一致性、代理进程存活以及 DHCP 关键选项完整性：

```bash
# 1. 不回显明文，仅对比 shared_secret 的 SHA256 摘要（与控制节点 nova.conf 结果比对）
$ awk -F= '/^metadata_proxy_shared_secret/{gsub(/[ \t]/,"",$2); printf "%s",$2}' /etc/neutron/metadata_agent.ini | sha256sum

# 2. 核验指定 qdhcp 命名空间内 169.254.169.254:80、Option 121 与校验和补算规则
$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 ss -tlnp | grep 169.254.169.254:80
$ ip netns exec qdhcp-a1b2c3d4-5566-4788-99aa-bbccddeeff00 iptables -t mangle -S POSTROUTING | grep checksum-fill
$ grep -E "option:(mtu|classless-static-route)" /var/lib/neutron/dhcp/a1b2c3d4-5566-4788-99aa-bbccddeeff00/opts
```

除了节点上线预检，长期运行的监控大盘还应持续采集三项指标：一是每台网络节点 `qdhcp-*` 内 `dnsmasq` 与 `haproxy` 进程存活率；二是 `neutron-metadata-agent` 的 HTTP `403/404/5xx` 错误率与 P99 响应延迟（这能赶在业务批量交付前第一时间揪出密钥漂移、Socket inode 失联或并发瓶颈）；三是金丝雀虚机端到端「创建 → DORA 耗时 → `169.254.169.254` `200 OK` → `cloud-init status` 返回 `done` → 销毁」的全链路拨测指标，真正把「虚拟化能开机」变成「业务开箱即用」。

在事故复盘环节里，养成用三句话区分问题性质的习惯也非常有用：受影响面覆盖所有新建虚机、且抓包/HTTP 明确断在共享服务上的，归为平台共享基础设施故障；只在百台级并发扩容窗口出现 `502/504` 的，归为共享代理并发容量与重试风暴问题；而网络与元数据全部 `200 OK`、只有单台或某一张特定镜像复现的，则直接转交 Guest OS 镜像规范与 `user-data` 模板治理——如此分责，既不让平台团队替业务脚本背锅，也不让业务团队在错位的 `cloud-init` 报错里白白耗费整个下午。

## 总结

在今天这篇文章中，我为你详细讲解了虚拟机启动前六十秒内 DHCP、Metadata 与 `cloud-init` 这条串联依赖链的底层工作机制，以及为什么网络侧的一处小配置错误常常会伪装成「系统初始化失败」或「SSH 登录不上」。

回顾整条推演主线，我们先确立了控制面 `ACTIVE` 假象、多网卡路由竞争、「前两环属共享服务域、第三环属单机独立域」以及按可见性由高到低排查的坐标；随后抓包拆解了 `qdhcp` 命名空间里的 RFC 2131 DORA 四步交互、决定元数据寻址与 MTU 的 Option `121`/`26` 及精简客户端兼容性、引发启动卡顿的 `dhclient` 指数退避与 UDP 校验和卸载（`mangle CHECKSUM --checksum-fill`）、`dnsmasq` 的 `static` 静态应答与 `SIGHUP` 热加载、`br-tun` `table=22` 广播可达性以及 `T1`/`T2` 续期风险。

接着我们钻进 `169.254.169.254` 代理链路，还原了 `qdhcp`/`qrouter` 里 HAProxy 经 Unix Domain Socket 连接 `neutron-metadata-agent` 并附带 `HMAC-SHA256` 签名访问 `nova-metadata-api` 的五跳模型、DVR 本地代理定位、`http_proxy` 与 SSRF 安全边界；最后剖析了 `cloud-init` 的四阶段 systemd 状态机、`analyze show` 耗时定位、`#cloud-config` 魔数与 `sem/` 幂等信号量、黄金镜像清理铁律、`ConfigDrive` 与 OVN `put_dhcp_opts`/`ovnmeta-*` 路线，并通过密钥错配、并发雪崩、脚本依赖失败与脏快照四个现场案例收束了整套排查方法。

把今天的内容浓缩成一句话就是：**排查启动异常绝不能在症状出现的 `cloud-init` 里原地打转，而要顺着「影响面定域 → 核对 DHCP 地址与 Option `121` → 验证 Metadata HTTP 状态码与签名 → 定位 `cloud-init` 阶段与脚本输出」这条反推链一步步收网。**在下一篇文章 [[云原生/云网络数据面与故障定位/06 网络故障实验——单向不通、小包通大包不通、跨宿主机不通|06 网络故障实验]] 中，我们将把前五篇讲过的路径、流表、MTU、`conntrack` 和启动依赖全部搬上受控实验台，用对比实验亲手复现并区分云网络里最具代表性的三类故障。

## 参考资料

1. IETF RFC 2131, *Dynamic Host Configuration Protocol (DHCP)*: https://datatracker.ietf.org/doc/html/rfc2131
2. IETF RFC 3442, *The Classless Static Route Option for DHCPv4 (Option 121)*: https://datatracker.ietf.org/doc/html/rfc3442
3. IETF RFC 3927, *Dynamic Configuration of IPv4 Link-Local Addresses (`169.254.0.0/16`)*: https://datatracker.ietf.org/doc/html/rfc3927
4. OpenStack Neutron Documentation, *DHCP Agent & Metadata Agent Architecture*: https://docs.openstack.org/neutron/latest/admin/deploy-ovs-selfservice.html
5. OpenStack Nova Documentation, *Metadata Service & Config Drive*: https://docs.openstack.org/nova/latest/user/metadata.html
6. `cloud-init` Official Documentation, *Boot Stages, Module Frequency & Debugging*: https://cloudinit.readthedocs.io/en/latest/explanation/boot.html
7. 站内关联专栏：[[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|06 Neutron 架构]] · [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络]] · [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|04 安全组、conntrack、NAT 与连接异常]] · [[云原生/云网络数据面与故障定位/06 网络故障实验——单向不通、小包通大包不通、跨宿主机不通|06 网络故障实验]]
