---
title: "07 网络命名空间与 veth——造网络的最小零件"
date: 2026-12-21
tags: [Linux, 网络, 云原生, 容器, 故障排查]
keywords: [network namespace, netns, struct net, veth, veth pair, ip netns, setns, nsenter, unshare, loopback, peer_ifindex, netnsid, macvlan, ipvlan, bridge, NAPI]
aliases: [网络命名空间与 veth, netns, network namespace, veth pair, veth]
---

# 07 网络命名空间与 veth——造网络的最小零件

**摘要：**

在上一篇文章中，我为你详细讲解了策略路由与多路由表，也提到规则链与路由表是按网络命名空间隔离的，宿主机上的配置不会自动作用到容器里。今天这篇文章就把镜头拉到这套隔离的底座，拆开造出一个网络所需的两个最小零件：网络命名空间与 veth。我会先说明一个 netns 对应的是一整套独立的网络栈，而不是一块被藏起来的网卡，再沿着 `ip netns`、`setns` 与挂载点这组机制讲清名字、进入与释放的过程，接着回到 veth 的两端、队列与转发路径，最后用四种拓扑与容器网络的接缝把这两样零件拼起来。读完之后，你应当能够解释容器里的 `Network is unreachable`、veth 两端都起来却不通、`ip netns del` 之后设备还在这些现场，也知道什么时候该用 veth，什么时候该考虑 macvlan 或 ipvlan，以及四个经典现场从现象到根因的对应。

## 一个 netns 就是一套网络栈

在上一篇文章 [[Linux/网络转发与虚拟网络/06 策略路由与多路由表——rule 与 table 什么时候才用得上|策略路由与多路由表]] 中，我为你详细讲解了 rule 与 table 的配合方式，也留下了「规则链按网络命名空间隔离」这个前提没有展开。

今天我们就从这个前提出发，看看网络命名空间究竟圈住了哪些东西；它在 Linux 2.6.24 进入主线，与 PID 命名空间属于同一批基础设施改动，但隔离的对象完全不同。它的名字容易让人误以为是一个「装网卡的容器」，实际上内核里一个 netns 对应一个 `struct net` 实例，而 `struct net` 装的是整个网络子系统的状态，远不止设备列表。

按 `network_namespaces(7)` 的列举，netns 隔离的资源包括网络设备、IPv4 与 IPv6 协议栈、路由表、防火墙规则、`/proc/net` 目录、`/sys/class/net` 目录、`/proc/sys/net` 下的参数、端口号，以及 UNIX 域抽象套接字的命名空间。这份清单值得逐项读一遍，因为每一项都对应一类真实的排障困惑：容器里 `iptables -L` 看不到宿主机的规则，是因为表按 netns 挂载；容器里 `ss -lntp` 看不到宿主机的监听端口，是因为端口空间本来就分开。

再往内核对象里看，`struct net` 按协议族和子系统拆成了 `core`、`ipv4`、`ipv6`、`nf`、`xt`、`ct`、`unx` 等子结构，分别装协议栈参数、FIB 与邻居表、netfilter 钩子与表、连接跟踪表以及抽象套接字命名空间。设备列表挂在 `dev_base_head` 上，回环设备由 `loopback_dev` 指向，这些字段没有一个在命名空间之间共享，所以一个 netns 从网络角度看几乎就是一台独立的机器。

这些子结构并不是简单地把全局变量放进一个结构体，而是让每个 netns 拥有自己的协议栈注册实例、sysctl 表、邻居表与连接跟踪表，**不同命名空间里的同一个 sysctl 名会读出不同的值**。

你可以用一组命令把这种隔离直接看出来，下面先建一个名为 `probe` 的命名空间，再分别查看它的链路与路由。

```bash
$ ip netns add probe
$ ip -n probe -br link show
lo               DOWN           00:00:00:00:00:00 <LOOPBACK>

$ ip -n probe route show
# 无输出
```

上面输出里只有一只 `lo`，状态是 `DOWN`，MAC 是全零，路由表完全为空，这就是一个新命名空间刚创建时的全部家当。`DOWN` 表示设备没有被管理性启用，与有没有地址无关；`mtu 65536` 是回环设备的取值，回环不走真实链路，不需要迁就以太网的 1500 字节。

`qdisc noop` 表示设备没启用时不挂队列规则，此刻的显示并不代表它没有队列能力，等设备拉起来之后队列才会按配置挂上。等你把 `lo` 启用之后再执行 `ip -d link show lo`，就能看到 `qdisc noqueue` 与 `state UNKNOWN`，这两个字段的组合恰好说明它是一只没有载波概念的回环设备。

在新命名空间里 `ping 127.0.0.1` 得到的不是超时，而是 `Network is unreachable`，因为路由查找阶段就没有找到可用路由，内核直接以 `ENETUNREACH` 返回。

```bash
$ ip netns exec probe ping -c1 127.0.0.1
connect: Network is unreachable

$ ip netns exec probe ip link set lo up
$ ip netns exec probe ip addr show lo
    inet 127.0.0.1/8 scope host lo
    inet6 ::1/128 scope host
$ ip netns exec probe ping -c1 127.0.0.1
64 bytes from 127.0.0.1: icmp_seq=1 ttl=64 time=0.035 ms
```

这段输出里最容易被忽略的一点是，回环地址 `127.0.0.1/8` 与 `::1/128` 已经自动配好了，你只需要把设备拉起来，不必先手工执行 `ip addr add`。回环设备是内核为每个新命名空间自动补上的，地址也是内核识别 `IFF_LOOPBACK` 标志之后自动配的，所以「新命名空间里什么都没有」的准确含义是只有一只待启用的回环设备。

`Network is unreachable` 这条报错的含义常被误读，它不是「网线没插」，而是内核在路由查找阶段没找到可用路由，设备 DOWN 时挂在它上面的路由不可用，连本地回环都进不了转发路径。这条线索在容器里价值很高：应用报 `connect: Network is unreachable` 时，先去看 `lo` 是否启用，比翻应用配置要快得多，尤其是没有 `ip` 工具的精简镜像。

一个常见的困惑是容器里跑的 `ss` 或 `ip` 为什么看不到宿主机的对象，原因是这两个工具通过 netlink 与 procfs 读取调用者所在的 netns，它们并没有跨命名空间查询的参数。

除了 `lo` 与回环地址，内核不会从创建者的命名空间继承任何地址、路由、防火墙规则或端口占用，这套「干净继承」的取向就是后面一切配置都要从零做起的根源。

把宿主机与新建命名空间并排画出来，共享与隔离的边界就很清楚了，两边共享同一套内核代码与物理资源。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph INIT["init_net 宿主机"]
        I1["eth0 等物理设备"]
        I2["FIB、邻居表与 socket"]
        I3["nftables 规则与 conntrack 表"]
        I4["22、80、443 等端口"]
    end
    subgraph NEW["新建的 netns"]
        N1["lo 由内核自动补，默认 DOWN"]
        N2["FIB 几乎为空"]
        N3["另一套规则与连接跟踪表"]
        N4["独立端口空间，可以再监听 80"]
    end
    INIT -.->|"创建时不继承任何配置"| NEW
```

如上图所示，两套网络栈里同名的设备、地址、规则与端口各自存在一份，彼此不构成冲突，但共享的仍是同一个内核与同一批物理资源。

需要说明的是，`/proc/net` 与 `/proc/sys/net` 的隔离靠的是 procfs 按进程的 netns 切换视图，`/proc/net` 本身是指向 `/proc/self/net` 的符号链接，所以你读谁的文件就在看谁的网络栈。这里有一个必须提前说清的边界：**netns 隔离的是可见性，不是安全边界**，它不隔离内核代码、CPU、内存与设备文件。

与之类似，`/sys/class/net` 也按当前任务的 netns 过滤设备，在容器里读它只会看到容器自己的 `lo` 与 `eth0`，所以同一个 sysfs 路径在不同命名空间里回答的是不同问题。

真正把容器关进沙箱的还有 cgroups、capabilities、seccomp 与 LSM 这一批机制，netns 只负责其中「看得见哪些网络对象」的那一角，主机名与内核版本这类 UTS 与全局信息也不归它管。

关于进程与命名空间的关系，有一句流传很广但表述不准的话：同一进程可以在不同 netns 里看到不同的网络世界；准确的说法是同一份程序运行在不同 netns 里会看到不同世界，一个进程在任一时刻只属于一个 netns。

机制落在每个任务的 `nsproxy` 指针上，`nsproxy` 里存着这个任务所属的各类命名空间，`fork()` 出的子进程继承父进程的 `nsproxy`，`setns()` 则改变调用它的任务的归属。由此可以推出两个实践结论：想进入某个命名空间排查，正确做法是在子进程里 `setns()` 然后立刻 `execve()`；已经打开的 socket 不会被 `setns()` 搬走，它在创建时就绑定了原来的 `struct net`。

判断两个进程是否处在同一个 netns，不需要记忆名字，直接比较内核对象即可，`readlink /proc/<pid>/ns/net` 输出里方括号中的数字就是 nsfs 的 inode 号。

```bash
$ readlink /proc/<pid-a>/ns/net
net:[4026531992]
$ readlink /proc/<pid-b>/ns/net
net:[4026531992]
```

两个数字相同就说明两个进程处在同一个网络命名空间，名字只是文件系统上的别名，换一个名字或删掉名字都不会改变这个 inode。如果 inode 相同但名字不同，说明两个名字指向同一个命名空间，这种「一名多挂载」在手工调试与容器运行时里都可能出现，判断归属时始终以 inode 为准。

排查网络问题时，最大的浪费往往发生在「看不该看的机器」上，宿主机 `ss` 看不到容器端口、容器里 `ip route` 只有一条默认路由，都是同一类错误。

```bash
$ readlink /proc/self/ns/net          # 我当前在哪套栈里
$ lsns -t net                         # 按类型列出所有 netns
$ ip netns exec probe ip link show    # 按名字进入执行
$ ip -n probe link show               # 不进入也能看
$ cat /proc/<pid>/net/dev             # 看某个进程所在栈的设备计数
```

`lsns -t net` 的列依次是命名空间 inode、类型、进程数、代表进程、用户与命令，具体列名随 util-linux 版本略有差异，但它的用途稳定：把内核里现存的命名空间连同那些没有名字的也一起列出来。

任何命令执行前先确认它看的是哪套栈，是排查网络问题最便宜也最有效的一步，后面所有拓扑与故障现场都默认你已经养成了这个习惯。

## 名字、进入与释放：netns 的生命周期

理解了 netns 是一套独立的栈，接下来要回答的是它怎样被命名、怎样被进入、又怎样被释放，这一层全是用户态约定与文件系统引用计数。`ip netns` 是一组用户态约定的集合，不是内核接口；内核只知道「任务属于哪个 netns」，不知道「这个 netns 叫什么名字」，名字完全由 iproute2 维护在 `/var/run/netns` 目录下。

`ip netns add NAME` 在一个子进程里执行 `unshare(CLONE_NEWNET)` 造出新的 `struct net`，打开 `/proc/self/ns/net` 拿到指向它的文件描述符，再把这个描述符绑定挂载到 `/var/run/netns/NAME`，这三步缺任何一步名字都不会出现。iproute2 在挂载之前还会把 `/var/run/netns` 设为共享挂载，让挂载事件能传播到其他 mount 命名空间，这样某个视图里卸载它时其他视图也能看到变化。

关键在第三步：**名字不是内核对象的属性，而是文件系统上的一个挂载点**，打开这个路径就拿到了一个可以交给 `setns()` 的文件描述符。`ip-netns(8)` 写得很直白：按约定，一个有名字的网络命名空间就是 `/var/run/netns/NAME` 这个可打开的对象，持有它的描述符就能让命名空间活着。

这解释了几件原本费解的事：命名空间能在没有进程时继续存在，是因为挂载点持有引用；删掉名字不等于销毁命名空间，因为还有别的引用；`ip netns list` 看到的每一项，本质上都是那个目录下的一个挂载点。

反过来，网络命名空间也不会因为进程退出就立刻消失，只要 `/var/run/netns` 下的挂载点还在，它就能被之后的 `ip netns exec` 重新进入，这也是手工测试环境能在命令之间保持状态的原因。

```bash
$ stat -L -c '%i' /var/run/netns/probe
4026531992
$ ip netns exec probe readlink /proc/self/ns/net
net:[4026531992]
```

两个数字一致，说明「名字 probe」与「nsfs inode 4026531992」指向同一个对象，这个对照在排查「名字还在但设备没了」或「设备在但名字没了」时特别有用。`ip netns add` 需要 `CAP_SYS_ADMIN` 或等价的用户命名空间能力，并且要求 `/var/run/netns` 可写、可挂载，多数容器默认没有这个权限，失败时先看报错是权限问题还是挂载点问题。

在容器里执行它会失败，报错通常是挂载相关的 `Operation not permitted`，这不是命令写错了，而是这类环境本来就不允许再造下一层命名空间。子命令的分工可以分成几组：`add`、`del`、`list` 管名字与挂载点，`exec`、`pids`、`identify`、`attach` 管进入与归属查询，`set`、`list-id`、`monitor` 管 nsid 与事件观察。

`ip netns monitor` 可以实时打印命名空间的增删事件，调试那些会动态创建与销毁 netns 的脚本时，它能帮你确认某次删除到底有没有落到挂载点上。`ip netns pids NAME` 靠遍历 `/proc` 找出以该命名空间为主命名空间的进程，进程多时偏慢；`ip netns identify [PID]` 反查进程所在命名空间的名字，它只认识有名字的那些。

`ip netns list` 的输出里偶尔会带一个 `(id: N)`，这个 N 是 nsid，即一个对端命名空间在当前命名空间里的编号，用于让 netlink 消息不必携带 inode 这种大整数。

```bash
$ ip netns list
probe (id: 0)
$ ip netns list-id
nsid 0 (iproute2 netns name: probe)
```

不要把 nsid 与 `readlink /proc/<pid>/ns/net` 里的 inode 号对上，一个是当前视图里的局部编号，一个是 nsfs 的全局身份，`ip netns list-id` 才是把两者翻译成名字的工具。

`ip netns exec NAME cmd` 与 `nsenter -t PID -n cmd` 都能让人进到命名空间里，但走的路不同，差别集中在怎么定位目标、要不要动 mount 命名空间、`/etc` 下的配置文件跟不跟着切。`ip netns exec` 会额外创建一个 mount 命名空间，并在其中把 `/etc/netns/NAME/` 下的文件绑定到 `/etc/` 的传统位置，目的是让不感知命名空间的应用程序也能拿到该命名空间专属的配置。

最常用的就是 DNS 配置：给某个用于隔离的 netns 准备一份独立的 `resolv.conf`，再用 `ip netns exec` 启动应用，它就会自然读到那份文件。反过来，用 `nsenter --net` 进去排查 DNS 问题时，`/etc/resolv.conf` 还是调用者视角的那份文件，容器里真正的 `resolv.conf` 是运行时在容器的 mount 命名空间里注入的。

所以「进容器看 DNS 配置」这件事经常得到错误结论，只用 `nsenter -n` 看不到容器 mount 命名空间里的文件，需要连同 mount 命名空间一起进入或直接读容器进程的根目录。`ip netns exec` 之所以要在子进程里 `setns()` 再 `execve()`，是因为线程之间共享命名空间视图，已经打开的 socket 也不会迁移，fork 一下能把这两类污染挡在子进程里。

`setns()` 本身不要求进程立刻 `execve()`，但只调用 `setns()` 再继续跑原有代码，已经创建的 socket、文件描述符与线程状态都会停留在旧假设里，所以 iproute2 选择用 fork 加 exec 隔离这一步。两条路之间还有一个桥是 `ip netns attach NAME PID`，较新的 iproute2 提供这个子命令，它把某个已有进程的网络命名空间命名到 `/var/run/netns` 下。

如果既有进程已经退出，`/proc/<pid>/ns/net` 路径也就随之消失，此时只能靠还记得路径的文件描述符或者 `/var/run/netns` 下的挂载点来找回它，这也是为什么长期存在的命名空间通常会先 attach 一个名字。容器运行时创建的命名空间通常不挂在 `/var/run/netns` 下，遇到这种没有名字的命名空间，用 `attach` 比手工去找 `/proc/<pid>/ns/net` 再拼路径方便得多。

`unshare -n cmd` 则完全不命名，命令退出后命名空间就可能被销毁，适合一次性隔离与脚本内临时验证，不适合需要长期存在的测试环境。`ip netns del` 的真实语义需要读 man 手册才准确：如果名字存在于 `/var/run/netns`，它会被卸载并移除挂载点，若这是该命名空间的最后一个使用者，命名空间被释放。

手工把某个进程的 `/proc/<pid>/ns/net` 绑定挂载到 `/var/run/netns/NAME`，效果与 `ip netns attach` 类似，前提是你有挂载权限并且知道该进程的 pid，这个办法在没装新版 iproute2 的机器上也能用。

命名空间被释放时，其中的物理设备会被移回初始命名空间，而 veth 这类虚拟设备会被直接销毁；如果还有其他使用者，命名空间继续存在，直到最后一个引用消失。

另外，删除也可能失败，原因是这个挂载点在别的 mount 命名空间里还在使用，这时需要先处理持有它的挂载视图。

还有一个细节是**删除命令只处理名字，不负责停止进程**，如果进程在以该命名空间为主命名空间运行，删掉名字之后进程照常工作，只是失去名字，下一次排查时连「它叫什么」都答不上来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["ip netns add probe"] --> B["fork 子进程<br/>unshare(CLONE_NEWNET)"]
    B --> C["打开 /proc/self/ns/net<br/>得到 nsfs 文件描述符"]
    C --> D["bind mount 到 /var/run/netns/probe"]
    D --> E["持有引用，可被 setns 进入"]
    F["ip netns exec probe cmd"] --> G["fork 子进程<br/>setns 到目标 netns"]
    G --> H["execve 运行命令<br/>socket 在新栈里创建"]
    I["ip netns del probe"] --> J["卸载挂载点并删除名字"]
    J --> K{"还有引用吗"}
    K -->|"有"| L["命名空间继续存活"]
    K -->|"没有"| M["释放 netns<br/>物理设备回迁，veth 销毁"]
```

如上图所示，创建与进入都绕不开「先 fork、再改任务归属、最后 exec」这条路径，而删除只是去掉一个引用，真正的释放由引用计数决定。这也就引出 `ip netns del` 的三个坑，第一个坑是**删完名字后命名空间还在**，进程仍持有它，或者某个 mount 命名空间还挂着它。

此时 `ip netns list` 已经看不到名字，`lsns -t net` 却还能看到，这种不一致正是「明明删了怎么还在」的来源，以 `lsns` 的输出为准更可靠。第二个坑是物理设备会突然出现：把 `eth0` 移进某个 netns、在里面起一个后台进程，再执行 `ip netns del`，`eth0` 并不会立刻回到默认命名空间。

设备「回来」的时刻由最后一个使用者决定，不由删除命令决定，线上表现就是某块网卡在宿主机上消失很久，又在某个时刻莫名回来。第三个坑是 veth 的命运与物理设备相反，**命名空间被释放时其中的 veth 会被销毁**，所以宿主机上还能看到一对 veth，说明它所属的命名空间仍活着，只是名字被删了或者从来就没起过名字。

清理的正确顺序是先杀进程、再处理名字，最后用 `lsns` 复核视图，不要只删名字就以为结束了。

```bash
$ ip netns pids probe
$ ip netns pids probe | xargs -r kill
$ ip netns del probe
$ lsns -t net | grep -c probe
0
```

如果某个命名空间是容器运行时创建的，没有名字也没有挂载点，清理动作要对应到运行时或容器生命周期，直接 `ip netns del` 对它无效。命名空间数量也没有独立的硬上限，内核对非初始用户命名空间创建的对象有按用户计算的配额，`/proc/sys/user/max_net_namespaces` 控制每个用户能创建多少网络命名空间。

这个文件随 4.9 内核的 `/proc/sys/user` 目录一起出现，默认值在不同内核配置与发行版上可能不同，0 通常表示不设限，具体语义与默认值以本机读数和内核文档为准。真实环境里先撞到的限制通常是内存与文件描述符，而不是这个计数器，因为每个 netns 都带着一套协议栈状态与设备对象。

真正的容量规划要按每个命名空间的对象数量估算，一套带桥、带 veth、带 conntrack 的 netns 占用的内存远高于一个只有 `lo` 的空壳，压测之前先量一下单实例的开销再乘规模。

## veth：一根不会思考的管子

理解了 netns 这套栈，接下来要看的是把两套栈接起来的零件，veth 的定义短到只有一句话：它总是成对创建。

```bash
$ ip link add veth-a type veth peer name veth-b
$ ip link set veth-b netns probe
$ ip -d link show veth-a
3: veth-a@if2: <BROADCAST,MULTICAST> mtu 1500 qdisc noqueue state DOWN mode DEFAULT
    link/ether 6a:1f:83:2b:0c:11 brd ff:ff:ff:ff:ff:ff
    veth
    link-netnsid 0
```

也可以在创建时直接指定两端的归属，`ip link add veth-a netns ns-a type veth peer name veth-b netns ns-b` 一条命令就把两端分别放进两个命名空间，省掉两次 `ip link set`。

`veth(4)` 的表述是，在一端发出的报文会立即从另一端收到，并且当任意一端处于 down 状态时，这一对链路的状态就是 down，后一句是排查时最常引用的判据。

这个「任意一端 down 链路就 down」的语义决定了 veth 的载波不是由本地配置单独决定的，而是两端状态的合成结果，所以排障时永远要同时看两边。

上面输出里设备名后面的 `@if2` 表示对端的接口索引是 2，只有当对端不在当前命名空间时这个后缀才会出现，`link-netnsid 0` 则说明对端确实在另一个命名空间。

找不到对端时有一个直接手段，veth 驱动会在统计信息里暴露对端的接口索引，用 `ethtool -S` 过滤一下就能拿到。

```bash
$ ethtool -S veth-a | grep peer_ifindex
peer_ifindex: 2
```

`link-netnsid` 给的是一个 nsid 编号，需要 `ip netns list-id` 才能翻译成名字，这条线索在清理残留设备时很有用，结合对端索引可以定位持有它的命名空间。关于 veth 最值得记住的一句话是：**它是一根网线，不是一台交换机**，这句话不是修辞，而是能力边界的精确表述。

它不学习，网桥有转发表会记住源 MAC 出现在哪个口，veth 没有表可学，进来的帧只有唯一去处，掉进来的帧不会在本地被复制或改写。它不决策，网桥会在转发、泛洪、上交本机之间三选一，路由器会查 FIB，veth 没有「选择」这个动作，也就不存在「按策略丢弃」。

也因为没有决策能力，veth 上不存在 `bridge` 那样的 FDB，也不存在 `tc` 之外的入向分类，所有「按条件选路」都发生在它两端的协议栈里。说 veth 会丢包，只可能来自两种情形：对端已经不存在，或者资源不足，两种都属于异常路径而非策略，看到丢包先确认对端还在不在。

它不封装，帧从一头进去是什么样，从另一头出来还是什么样，没有额外头部、没有 MTU 换算、没有校验和重算。这一点把它与 tun/tap、VXLAN 这些设备彻底区分开来，后者的「另一端」要么是用户态进程，要么是 UDP 封装，都需要额外的封装与解封装动作。

它不排队，veth 默认的 qdisc 是 `noqueue`，报文直接交给对端，不经过排队与调度，需要限速或整形时要自己挂 qdisc。实现层面只有一段很短的逻辑：发送函数从驱动私有数据里取出 `priv->peer`，把 `skb` 直接交给对端的接收路径，对端此后就和真的从网线上收到一帧一样走完整的协议栈处理。

对端收到 `skb` 之后走的是与本机收到物理帧相同的入口，区别只在它不会触发硬件中断，也不会重新计算校验和，所以**协议栈看到的仍然是一个合法的以太网帧**。

这条路径没有 DMA、没有中断、没有 PCIe 事务，`skb` 的载荷也不复制，省掉的是硬件那一侧的搬运与中断处理。不过没有硬件搬运不代表没有成本，对端接收路径仍然要做协议栈入口处理，这一步的形态在不同内核与配置下并不相同。

没有开启 XDP 时，veth 更多是通过 `netif_rx` 把 `skb` 送进协议栈，走软中断与 backlog；开启 XDP 或需要 GRO 聚合时，收包会走 NAPI 轮询路径，两条路径的吞吐与延迟特征并不相同。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    APP["ns A 里的应用 write()"] --> PA["veth-a<br/>tx 计数 +1"]
    PA -->|"取 priv->peer，交给对端入口"| PB["veth-b<br/>rx 计数 +1"]
    PB --> RB["ns B 的协议栈入口<br/>netif_rx 或 NAPI 轮询"]
    PA -.->|"A 端抓包点：发送路径上"| T1["同一帧 F"]
    PB -.->|"B 端抓包点：接收路径上"| T2["同一帧 F"]
```

如上图所示，同一帧在两端各出现一次，中间隔着一次 `skb` 的旅程，而两端抓包点所处的路径位置并不相同。veth 在内核里就是两条设备记录，一端在 `init_net`、一端在容器的 netns，两端各有自己的 `struct net_device`，通过驱动私有数据里的 `peer` 指针相互指认。

两个 netdev 对象意味着两套独立属性，MAC 地址在创建时随机生成，两端看起来像两块无关的网卡，MTU、qdisc、队列长度与收发计数器也都各自独立。计数器是判断「包到底过去了没有」最便宜的证据，正常情况下 A 端发出的包数应该等于 B 端收到的包数，两端不等时差值要么来自丢弃，要么来自聚合。

GRO 打开时 B 端会把连续多个帧合成一个 `skb` 上交，于是 B 的 `rx_packets` 小于 A 的 `tx_packets`，但字节数大体相当。

判断聚合影响还有一个办法是同时看字节数，`rx_bytes` 与 `tx_bytes` 大体相等而包数差一截，基本就可以认定是 GRO 把多个帧合并成了大包。

```bash
$ ip -s link show dev veth-a
3: veth-a@if2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP
    RX: bytes  packets  errors  dropped missed  mcast
    0          0        0       0       0       0
    TX: bytes  packets  errors  dropped carrier collsns
    1260       10       0       0       0       0
```

看到「发了一千收九百」时先别急着找丢包，先看是不是聚合造成的计数口径差，再对照 `tc -s qdisc` 与 netfilter 的计数。

`ip -s link` 里，`RX packets` 与 `TX packets` 用来和另一端对照，`RX dropped` 要结合 `tc -s` 与 netfilter 计数交叉验证，`TX dropped` 在对端消失或资源不足时会增长，单看某一个计数容易误判。MTU 独立这一点还埋着一个陷阱，两端 MTU 可以不同，真正生效的是路径上最小的一跳，而一端在命名空间里时你很难在另一侧看到它的 MTU 设置。

于是「容器里设了 1450、宿主侧的 veth 还是 1500」这种局部一致、全局不一致的状态非常常见，表现是大包不通、小包正常。veth 的链路状态有一个明确语义：任意一端 down，这一对的链路状态就是 down，实践中的表现是只有一端 `up` 时那端会出现 `NO-CARRIER`。

```bash
$ ip link set veth-a up
$ ip -br link show veth-a
veth-a    DOWN    6a:1f:83:2b:0c:11 <NO-CARRIER,BROADCAST,MULTICAST,UP>

$ ip -n probe link set veth-b up
$ ip -br link show veth-a
veth-a    UP      6a:1f:83:2b:0c:11 <BROADCAST,MULTICAST,UP,LOWER_UP>
```

这里需要纠正一个流传甚广的说法：veth 的 `state` 字段总是 `UNKNOWN`；这个说法在早年的内核上确实成立，但主线 veth 驱动已经处理了载波。

`veth_open()` 会依据对端是否处于管理性启用状态来点亮或熄灭载波，所以两端都起来时看到的是 `UP` 而不是 `UNKNOWN`，回环设备与 tun/tap 这类没有载波概念的对象才仍然显示 `UNKNOWN`。

由此得到一个判据：不要用 `state` 字段单独下结论，**要看 `UP` 与 `LOWER_UP` 两个标志位的组合**，`UP` 表示管理性启用，`LOWER_UP` 表示对端载波就绪。veth 上一端不通时，典型组合是 `NO-CARRIER` 加 `UP`，含义是「本地启用了，但对端没起」，与「配置错了」是完全不同的两类问题，先把对端拉起来再看。

veth 的两端可以放在任何地方，但只有在不同的转发域里才有意义，转发域指的是「帧进入之后会经过谁」的集合，一个命名空间的协议栈算一个域，一座网桥也算一个域。

把两端放进同一个命名空间，得到的是一根自环的管子，它在技术上能工作，配上同网段地址甚至能 ping 通，但不构成任何拓扑。判断自己有没有犯这个错，看两个接口是否出现在同一套 `ip -d link` 视图里、`@ifN` 指向的编号是否也在同一张设备表上就够了。

更危险的做法是把两端接到同一座网桥上，这构成一个标准的二层环路，而 Linux 网桥的 STP 默认是关闭的，广播帧会沿着环路无限循环并被反复放大。这个实验在笔记本上做，几十秒内就能把软中断打满、把 shell 卡死，它同时也是理解「为什么生产网桥要开 STP 或者做防环」的绝佳反面教材。

正确的用法只有两种：一端留在 `init_net` 当跳线或桥口，另一端进命名空间当网卡；或者两端分属两个命名空间，构成一条点对点链路。前者是容器网络的默认形态，后者是测试网络的常用形态，两种用法都保证帧跨过一个边界，而不是在同一个协议栈里打转。

## 用两个零件搭出四种拓扑

有了 netns 与 veth，几乎所有「见过的」虚拟拓扑都能搭出来，差别不在原理，而在命令条数、二层域的有无与后续维护成本。最简单的形态是两个命名空间直连，两端各占一个 netns，一根 veth 充当网线，每端配地址、起设备、起 `lo` 三步，先建两个 netns 再拉线更不容易乱。

```bash
$ ip netns add node-a
$ ip netns add node-b
$ ip link add eth-a type veth peer name eth-b
$ ip link set eth-a netns node-a
$ ip link set eth-b netns node-b
$ ip -n node-a addr add 10.0.0.1/24 dev eth-a
$ ip -n node-a link set eth-a up
$ ip -n node-a link set lo up
$ ip -n node-b addr add 10.0.0.2/24 dev eth-b
$ ip -n node-b link set eth-b up
$ ip -n node-b link set lo up
$ ip netns exec node-a ping -c1 10.0.0.2
```

每端都是「加地址、起设备、起 lo」三步，缺任何一步都会以不同形式失败：只加地址不起设备报文发不出去，只起设备不加地址路由查不到，忘了 `lo` 会让依赖本地端口探测的应用连带失败。这种拓扑几乎没有额外成本，一条命令就是一根线，两端各一条直连路由由内核自动生成，`ip route get` 能直接看到出接口与源地址。

要验证同一服务在两个隔离网络里的行为差异，可以再建一对命名空间，把同样的地址段与路由重复一遍，这种「平行世界」测试不需要任何虚拟化硬件。它的局限同样明显，只能连两个点，第三个命名空间想加入就得再拉一根线，并且需要额外决定谁来做三层转发。

用途集中在小范围验证：验证某个服务在隔离网络视图里的行为、验证应用在特定 MTU 或特定源地址下的表现、验证两个进程之间只有一条通路时的失败模式。

想要三个及以上的节点互通，就得引入一台「交换机」，Linux 网桥在这个组合里扮演的正是这个角色，而 veth 退化成跳线。

```bash
$ ip link add br-lab type bridge
$ ip addr add 10.10.0.1/24 dev br-lab
$ ip link set br-lab up
$ ip link add veth-a1 type veth peer name eth-a1
$ ip link set eth-a1 netns node-a
$ ip link set veth-a1 master br-lab
$ ip link set veth-a1 up
$ ip -n node-a addr add 10.10.0.11/24 dev eth-a1
$ ip -n node-a link set eth-a1 up
$ ip -n node-a route add default via 10.10.0.1
$ ip netns exec node-a ping -c1 10.10.0.12
```

桥上的 veth 一眼就能认出来，`ip link show` 的输出里带 `master br-lab`，说明它已被桥接管，此时它不再拥有 IP，只是一个二层口，`ip -d link` 还能看到它的桥口状态。

桥自己必须配一个地址，否则它只是台交换机，命名空间的默认网关无处可指，这一点和 `docker0` 的双重身份是同一件事。

这套结构就是容器网络的雏形，同网段的节点通过桥直接二层互通，跨网段与出网走桥的 IP 层，`ip_forward` 打开之后桥上的 IP 地址就能充当网关。

它的代价是引入了广播域与转发表，规模上去之后广播与泛洪会成为可见成本，桥上的所有口在二层上没有天然隔离，需要额外规则才能拆开。转发判据与 FDB 的细节在 [[Linux/网络转发与虚拟网络/02 二层转发与网桥——MAC 表、泛洪与 STP|二层转发与网桥]] 里已经展开，这里只需要记住桥把多个二层域缝成了一个更大的二层域。

第三种是纯三层做法：不建桥，每个命名空间与宿主机之间是一段点对点链路，宿主机当路由器。

```bash
$ ip netns add node-c
$ ip link add rt type veth peer name eth-c
$ ip addr add 10.20.0.0/31 dev rt
$ ip link set rt up
$ ip link set eth-c netns node-c
$ ip -n node-c addr add 10.20.0.1/31 dev eth-c
$ ip -n node-c link set eth-c up
$ ip -n node-c link set lo up
$ ip -n node-c route add default via 10.20.0.0
$ sysctl -w net.ipv4.ip_forward=1
```

`/31` 是点对点链路的常用写法，符合 RFC 3021，两端只有彼此，没有广播地址可浪费；用 `/30` 也可以，代价是两个无用地址，在 `/31` 链路上两端地址只有一个对端，ARP 表最多只有一条动态项，任何多余的广播都会显得很刺眼。

这里的关键差距在于二层域：点对点链路上 ARP 只发生在两端之间，没有广播域，也不存在转发表，宿主机为每个命名空间维护一条路由。与网桥方案相比，省掉一座桥意味着少一个故障点、少一层广播，但每个命名空间对应宿主机上的一条路由，容器数增长时路由表会线性增长。

跨命名空间通信必须经过宿主机的 IP 层，因此 `ip_forward` 与 FORWARD 链是必须过的关，出网还需要 NAT 或对端有回程路由，这也是三层方案必须开转发的原因。

隔离天然更好，因为默认没有二层互通，但这同时意味着想临时让两个命名空间互通时，不能靠「插到同一座桥上」这种操作，只能加路由或加转发规则。`ip_forward` 是每个 netns 独立的参数，在一个命名空间里把它打开对宿主机没有影响，关掉容器的转发能力也不会影响宿主机的转发。

节点少时三层方案更干净，节点多到几十上百时，宿主机路由表会变得难以维护，人们又会回到按节点聚合或按网段聚合的做法上去，没有更先进，只有此时更便宜。

第四种是命名空间里再套命名空间，内核里命名空间之间没有层级限制，一个命名空间里创建出来的命名空间与外层是平等的对象，只是创建者不同。但嵌套有两处现实摩擦，第一处是可见性：`ip netns add` 把名字挂在 `/var/run/netns` 下，而 `ip netns exec` 执行时会新建一个 mount 命名空间。

在外层命名空间里执行 `ip netns add inner`，在常见实现里那个绑定挂载落在临时的 mount 命名空间内，命令一结束 mount 命名空间销毁，名字随之消失，内层的 netns 也可能因为失去持有者而被释放。

第二处是权限与路径，多层嵌套时每一层都要有创建命名空间与挂载的能力，容器环境里通常不具备，即便具备，`/var/run/netns` 在每个 mount 命名空间里的内容也不同。

嵌套拓扑还有一个隐蔽的后果是路由与规则都各自独立，**内层看到的默认网关其实是外层命名空间里的一个 veth 地址**，调试时要在两层分别 `ip route get`。

所以真正要复现复杂拓扑时，通行做法不是「物理嵌套」，而是让内层命名空间由常驻进程持有，再按进程路径进入。

```bash
$ ip netns exec outer unshare -n sleep 100000 &
$ lsns -t net
$ nsenter -t <pid> -n ip link show
```

`lsns -t net` 能把没有名字的命名空间也列出来，`nsenter -t <pid> -n` 按进程路径进入，整条链路不依赖 `/var/run/netns` 里的名字。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph T1["拓扑一 两点直连"]
        A1["node-a 10.0.0.1/24"] --- B1["node-b 10.0.0.2/24"]
    end
    subgraph T2["拓扑二 网桥互连"]
        A2["node-a eth-a1"] --- BR["br-lab 10.10.0.1/24"]
        B2["node-b eth-b1"] --- BR
        X2["后续节点"] --- BR
    end
    subgraph T3["拓扑三 三层路由"]
        A3["node-c eth-c 10.20.0.1/31"] --- H["宿主机路由与 ip_forward"]
        X3["node-d 再来一对"] --- H
    end
```

如上图所示，前三种拓扑的差别只在「帧进入之后经过谁」：直连只经过两个协议栈，网桥多一层 FDB 转发与广播域，三层路由则把帧拆成 IP 包交给宿主机查询路由。

嵌套拓扑在上面的结构之外再套一层持有关系，两层之间仍然靠 veth 连接，「嵌套」只体现在创建者与 mount 命名空间上，不改变转发路径本身。

这种结构适合两类场景：复现多层 NAT 或隧道叠加时的 MTU 与路由问题，以及在单机上模拟带多级路由器的拓扑做协议实验。

这些拓扑都只活在内存里，机器重启后 netns、veth 与桥都会消失，长期存在的测试环境要么在启动脚本里重建，要么交给容器运行时或网络插件来保管状态。

代价是可见性差，`ip netns list` 什么都看不到，必须用 `lsns` 与 `nsenter`，而且进程一退出拓扑就散，脚本必须自己保证生命周期，适合脚本化的一次性实验。

选择拓扑时值得问的不是哪种更先进，而是这套网络要活多久、要几个人维护、出问题时谁能看懂，一次性实验可以放心用嵌套，长期存在的测试环境适合网桥加命名空间。

## 容器网络里的位置：零件、接缝与边界

把这两个零件放回容器语境，先要厘清一个边界：**netns 不等于容器，容器是命名空间、cgroups 与 rootfs 三者的叠合**。容器用了命名空间，但命名空间可以脱离容器独立存在，这正是「用 netns 造测试网络」能成立的原理；命令行 `ip netns add` 造出来的东西可以配地址、跑服务、抓包、做路由，完全不需要镜像。

反过来，容器也可以不使用新命名空间，把容器配置成共享宿主网络，它就用宿主机的栈，隔离感消失但性能与兼容性最好。所以「容器网络」这个词描述的是一套组合，不是一个对象，拆开看就是 netns 圈出边界、veth 把边界接出去、网桥或路由决定通往哪里、netfilter 处理地址与端口。

把这四件事分开看，**容器网络的问题就能按层定位**：没有地址就看 netns 配置，地址对而不通就看 veth 与桥，通而不回就看 netfilter 与路由。

把这套接线沿着数据流画出来就是：Pod 的 netns 经一对 veth 接到宿主机的 `vethXXXX`，再经网桥或路由、netfilter 与 NAT 走到物理网卡，容器运行时负责创建前两样，CNI 插件负责把地址、路由与规则配到两端。容器里那只 `eth0` 与宿主机上那只 `vethXXXX` 是同一条线的两端，容器侧的配置由插件在命名空间内完成，宿主侧的配置在 `init_net` 里完成。

两侧各自只认自己那半段，理解了这层对应，容器网络里绝大多数「配置看起来都在、就是不通」的问题，都能退化成对某一侧半个链路的检查。Pod 的实现正好用到了 Netns 可以共享这一点，Pod 里的多个容器共享同一个网络命名空间，由 Infra 容器先创建并持有，其他容器加入进来。

这也就意味着对网络插件来说，需要重点配置的是 Pod 的 Network Namespace，而不是每个用户容器各配一份，容器间的 `localhost` 通信与单一 Pod IP 都由此而来。这部分设计在 [[云原生/容器运行时与镜像原理/05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面|单机容器网络]] 与 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|Kubernetes 网络模型与 CNI]] 里已经展开，这里只保留与两个零件相关的接缝。

容器运行时负责准备 netns 与 veth 这两样零件，CNI 插件负责配置地址、路由与规则，两者的职责边界在 [[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|容器的本质]] 里也有交代。

也正因为 Pod 共享同一个 netns，**Pod 内容器之间的流量会在协议栈内部完成，不经过宿主机的 veth**，抓包时不要指望在宿主侧看到这些包。

容器运行时通常不把 netns 挂到 `/var/run/netns` 下，所以你在宿主机上执行 `ip netns list` 看不到容器的命名空间，这不是命令失效，而是它压根没有名字。要进入这种命名空间，用 `nsenter -t <容器进程 pid> -n` 或较新 iproute2 的 `ip netns attach`，前者按进程定位，后者把它接进名字体系，进入前先确认目标进程还活着。

`ip netns pids` 与 `ip netns identify` 只认识有名字的命名空间，运行时创建的那些需要靠 `lsns`、`/proc/<pid>/ns/net` 或容器运行时自己的接口去找，有名字是使用 `ip netns` 子命令的前提。

把 veth 与 macvlan、ipvlan 放在一起对照，选择边界会更清楚，这三种设备都能把网络接出去，但接法完全不同，三者都属于虚拟网络设备这一族。

| 维度 | veth | macvlan | ipvlan |
| :--- | :--- | :--- | :--- |
| 结构 | 必须成对，另一端要有归属 | 挂在父接口上，无对端 | 挂在父接口上，无对端 |
| MAC 地址 | 两端各自一个 | 每个子接口独立 MAC | 子接口共享父接口 MAC |
| 与宿主机通信 | 天然可以，另一端就在宿主 | 默认不能，需要额外配置 | 默认受限，需看模式 |
| 典型用途 | 容器接入宿主、测试网络 | 容器直接拿物理网段地址 | 大量容器、规避 MAC 表压力 |

veth 需要另一端有东西接，它是一条线；macvlan 与 ipvlan 直接在物理网卡上分身，它们是一块网卡拆出来的逻辑接口，没有对端就只剩一块空网卡。选择判据可以简化成两问：第一问，是否需要一个可控的另一端，要做流量整形、要抓包、要让宿主机当网关，veth 是唯一顺手的选项，因为另一端就在你手里。

第二问，是否需要容器直接使用物理网段的地址、并且不希望经过宿主机转发，这时 macvlan 更合适，代价是容器与宿主机默认互不可达。容器数量很大、MAC 表成为压力时，才轮到 ipvlan，它的模式差异大，需要逐项确认，设备类型的全景与边界不在本篇展开。

macvlan 与 ipvlan 也各有边界，依赖父接口驱动能力，无线网卡与部分虚拟网卡不支持，选型前要用 `ip link add ... type macvlan` 做一次最小验证。

与 tun/tap 相比也能看出 veth 的定位：veth 是内核里两根设备记录之间的管道，tun 是三层 IP 包通往用户态进程的入口，tap 则是二层帧通往用户态进程的入口。

它们都可以作为隧道与虚拟网络的基础，但 veth 不涉及封装与用户态切换，隧道需要的那层封装在「隧道与封装」那篇里讲。

性能上，veth 省掉了硬件搬运，但没有省掉软件处理，一个包从 A 端进 B 端出，完整经历一次发送路径、可能的排队、对端一次接收路径与协议栈入口处理。这决定了两条边界：第一条是单核上限，veth 的收发通常落在少数几个 CPU 上，软中断一满，吞吐就到顶，与物理网卡的线速无关。

第二条是包长敏感，小包时瓶颈在每秒包数，每次收发都有固定开销，大包时瓶颈转向内存带宽与 `skb` 处理成本。所以同样是 10 Gbps 的流量，64 字节小包打 veth 比 1500 字节大包吃力得多，做基准测试时不注明包长与流数，得出的数字没有可比性。

XDP 是绕开一部分成本的手段，veth 驱动的 XDP 支持在 2018 年加入，目的正是给容器数据面提供一个可以在最窄卡口上执行的钩子。程序在 `skb` 进入协议栈之前运行，可以选择丢弃、通过或者重定向，但这条路径有两个副作用：开启 XDP 会启用 NAPI，改变收包路径，顺带影响 GRO 的行为。

不是所有内核都支持 veth 的原生 XDP，退回到通用模式时程序在协议栈入口执行，`skb` 已经分配，收益大打折扣，具体支持情况要以目标内核版本为准。

也要区分 XDP 与 tc：XDP 在驱动的收包路径上执行，tc 可以在发送侧与接收侧挂过滤器，两者的挂载点不同，不能互相替代。

升级内核之后同一套抓包与计数脚本可能得到不同结果，原因就是 veth 的 NAPI、GRO 与 XDP 交互在这些年改过多次，跨版本比对时要以本机实测为准。多队列也是常被问到的调优项，veth 驱动的通道数并非所有内核都可调，较新的内核才提供 `set_channels` 能力，老内核上 `ethtool -L` 会直接报不支持。

在性能数字上只给量级更诚实：单流吞吐通常受单核协议栈处理能力限制，小包转发落在数十万到百万 pps 量级，延迟在微秒量级，具体高度依赖 CPU、包长与是否挂 XDP。观测上最重要的一条是抓哪一头，A 端的抓包点位于发送路径上、驱动真正发送之前，B 端的抓包点位于接收路径上、协议栈处理之前。同一帧在两端各出现一次，中间隔着一个 `skb` 的旅程；接收端开启聚合时，抓到的可能是合并后的包，这时两端的包数本来就不该相等。

把抓包结果与两端的 `ip -s link`、`tc -s` 计数放在一起看，丢在哪一段通常只有一个解释，比反复猜测配置要可靠得多。

抓包看到的是「经过那个点」的帧，看不到在那个点之后才丢失的帧，据此可以反推丢失位置，比如两端都抓不到说明帧没离开发送端或在队列里被拦下。如果只有发送端抓得到，帧已经发出却没有进入接收端协议栈，问题在 veth 之后、对端协议栈之前，可能是对端命名空间已经释放或 XDP 丢弃。

如果两端都抓得到却仍然不通，帧已完整进入接收端，剩下的可能只在更上层，这时要去看路由、邻居表、netfilter 与回程。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["现象：两个 netns 之间不通"] --> B{"两端都 UP 且 LOWER_UP？"}
    B -->|"否"| R1["一端没启用：对端显示 NO-CARRIER"]
    B -->|"是"| C{"两端地址在同一网段？"}
    C -->|"否"| R2["改掩码，或补路由"]
    C -->|"是"| D{"邻居表有对端条目？"}
    D -->|"否"| R3["ARP 未回：查 rp_filter 与邻居状态"]
    D -->|"是"| E{"两端收发计数一增一减？"}
    E -->|"否"| R4["查 tc -s 与 netfilter 计数"]
    E -->|"是"| R5["包已到对端：问题在协议栈上层或应用"]
```

如上图所示，排查顺序本身就是为了省时间：先看链路标志位排除一端没启用，再看地址与路由排除配置错误，接着看邻居表确认二层解析，最后用计数把问题推到上层。

这套顺序背后的判据与 [[Linux/网络转发与虚拟网络/04 ARP 与邻居子系统——为什么改了 IP 还要清 ARP 表|ARP 与邻居子系统]] 和 [[Linux/网络转发与虚拟网络/05 路由表与转发决策——FIB、最长前缀与 ip route get|路由表与转发决策]] 里的机制一致，命名空间只是把这些表各自复制了一份，检查逻辑不变。

把四个经典现场收拢一下，第一个是容器里 `ping 127.0.0.1` 不通，根因几乎总是 `lo` 处于 DOWN，修复动作是在正确的命名空间里 `ip link set lo up`。

```bash
$ pid=$(pgrep -f <容器内主进程> | head -1)
$ readlink /proc/$pid/ns/net
$ nsenter -t $pid -n ip -br link show lo
$ nsenter -t $pid -n ip link set lo up
```

`127.0.0.1/8` 通常已经由内核自动配好，真正缺的是设备启用，所以处置动作是 `ip link set lo up` 而不是先 `ip addr add`，先看设备状态再查地址能省一轮操作。如果 `ip addr add` 报 `File exists`，恰恰说明地址本来就在，问题在设备状态；如果 `lo` 已经 UP 但应用端口不通，要去 `ss -lntp` 看监听地址，不要用重复加地址去掩盖设备问题。

第二个现场是 veth 两头都在但 ping 不通，按顺序看四件事：两端是否都启用了、地址是否在同一网段、路由是否存在、邻居表里有没有对端的 MAC。

```bash
$ ip -n node-a -br link show eth-a
$ ip -n node-b -br link show eth-b
$ ip -n node-a addr show eth-a
$ ip -n node-b addr show eth-b
$ ip -n node-b route
$ ip -n node-b neigh
```

四步对应四类根因，第一步对不上一端没 `up`，表现为 `NO-CARRIER`；第二步对不上是掩码或网段配错，典型是 `/24` 与 `/25` 混用或者两端配成同一个 IP。第三步缺路由，常见于只配了直连网段却想访问更远地址，或者默认网关指向了一个不存在的下一跳；第四步没有邻居表项，说明 ARP 请求发出去了没有回应。

第三个现场是能进不能出，现象是从外部能连进命名空间里的服务，命名空间里的进程却访问不了外部，要查的是出向路由、宿主机转发开关、反向路径过滤与地址转换四个环节。

```bash
$ ip netns exec node-a ip route get 8.8.8.8
$ sysctl net.ipv4.ip_forward
$ sysctl net.ipv4.conf.all.rp_filter
$ ip netns exec node-a sysctl net.ipv4.conf.eth-a.rp_filter
```

四个环节里最容易误判的是转发开关，`ip_forward` 是 netns 级参数，宿主机上的取值与命名空间里的取值是两回事，先在正确的命名空间核对取值。在容器里看到 `ip_forward` 为 0，并不代表宿主机也不转发，反之亦然；而 `rp_filter` 严格模式在策略路由或多路径场景下会静默丢包，表现为包出去了回不来。

NAT 的必要性则与地址规划直接相关，容器地址是私网段时，出了宿主必须做源地址转换，否则对端没有回程路由，这一层在下一篇 netfilter 与 nftables 里接着讲。

第四个现场是删了容器但 veth 还在，宿主机上留着一批 `veth` 开头的设备，接在某个桥上或者干脆没有 master，容器已经不存在了。

```bash
$ ip -d link show type veth
$ ip netns list-id
$ ethtool -S veth1234 | grep peer_ifindex
$ lsns -t net
```

根因几乎都不是「设备忘了删」，而是「命名空间还活着」，前面已经引用过 veth 随命名空间释放而销毁的规则，所以反过来 **veth 还在，就说明还有一个 netns 持有它**。这个 netns 可能是有名字但被误以为已删除的，也可能是容器运行时挂在别处、`ip netns list` 根本看不到的，可以用 `lsns` 结合 inode 反查。

如果命名空间属于 Kubernetes 的 Pod，这个持有者可能就是 Pod 沙箱的 pause 进程，清理时要走 Pod 删除或运行时接口，而不是手工杀进程。

CNI 插件在创建失败时如果没有清理干净，也会在宿主机上留下半截 veth，排查这类残留时要同时看插件日志、容器运行时状态与 `ip -d link` 的 `link-netnsid`。

清理的正确顺序不是先删 veth，而是找到并清掉持有者：用 `ip netns pids` 或 `lsns` 找到进程，杀掉进程让命名空间自然释放，设备随之消失，不要只处理症状。如果只是想立刻消除视觉干扰，`ip link del` 任意一端也能连带删除整对，但那只是把症状盖住，泄漏的命名空间还在，下一次还会遇到同样的问题。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 网络命名空间与 veth 的内核机制、生命周期、四种拓扑与容器网络里的边界。

我们先从一个 `struct net` 实例讲起，看到 netns 圈住的是设备、地址、FIB、防火墙、连接跟踪、端口与 `/proc/net` 视图这一整套网络栈，它只隔离可见性而不是安全边界，新命名空间里只有一只默认 DOWN 的 `lo`。

接着我们沿着 `/var/run/netns` 的挂载点、nsfs inode 与引用计数，讲清了 `ip netns add`、`exec`、`attach`、`del` 的语义，也说明了删名字不等于释放、物理设备随最后一个使用者回迁而 veth 随命名空间销毁这两条相反规则。

然后我们拆开了 veth，看到它是两条 `struct net_device` 记录之间的一根管道，不学习、不决策、不封装、默认不排队，载波由对端状态决定，两端属性与计数器各自独立。

最后我们把两个零件接成直连、网桥、三层路由与嵌套四种拓扑，再放回容器网络里，看见容器里的 `eth0` 与宿主上的 `vethXXXX` 是同一条线的两端，CNI 做的事情就是替你把这两端都配好。

**网络命名空间只回答「看到哪个网络世界」，veth 只回答「这个世界的出口通向哪里」，其余一切拓扑都是在两者之间做接线。** 复杂拓扑的复杂度不来自零件，而来自接线方式带来的二阶成本：网桥带来广播域，三层路由带来路由表增长，嵌套带来可见性下降。

在下一篇文章中，我们会顺着报文离开 veth 之后的路，走进 [[Linux/网络转发与虚拟网络/08 netfilter 与 nftables——五个钩子点与它们挂的东西|netfilter 与 nftables]] 的五个钩子点，看看规则在路由判决前后分别能拦住什么。

## 参考资料

1. `ip-netns(8)`，iproute2 手册页，命名空间约定、`exec` 的 mount 命名空间行为与删除语义: https://man7.org/linux/man-pages/man8/ip-netns.8.html
2. `veth(4)`，Linux man-pages，veth 成对语义、链路状态与 `peer_ifindex` 的取值方式: https://man7.org/linux/man-pages/man4/veth.4.html
3. `network_namespaces(7)`，隔离资源清单、物理设备回迁与 veth 随命名空间销毁的规则: https://man7.org/linux/man-pages/man7/network_namespaces.7.html
4. `setns(2)`、`nsenter(1)` 与 `unshare(1)`，进入与创建命名空间的系统调用与用户态选项: https://man7.org/linux/man-pages/man2/setns.2.html
5. `ip-link(8)` 与 `lsns(8)`，设备创建、`netns` 属性与按类型枚举内核现存命名空间的方法: https://man7.org/linux/man-pages/man8/ip-link.8.html
6. Linux 内核文档 `/proc/sys/user/`，每用户命名空间配额与 `max_net_namespaces` 的语义: https://docs.kernel.org/admin-guide/sysctl/user.html
7. Linux 内核源码 `drivers/net/veth.c` 与 `net/core/net_namespace.c`，`struct net` 字段、veth 收发路径与 XDP 支持: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/drivers/net/veth.c
8. 内核提交 `veth: Add driver XDP`（2018，Toshiaki Makita）与 netdev 邮件列表关于回环地址自动配置的讨论（2009）: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/commit/?id=948d4f214fde43743c57aae0c708bff44f6345f2
