---
title: "02 VFS 虚拟文件系统——超级块、inode、dentry 与 file"
date: 2026-12-21
tags: [Linux, 文件系统, 内核]
keywords: [VFS, super_block, inode, dentry, file, dcache, 路径解析, RCU-walk, openat2, 硬链接, 引用计数, i_nlink, i_count, f_count, file_operations, inode_operations, dentry_operations, super_operations]
aliases: [VFS 虚拟文件系统, 虚拟文件系统, VFS, 超级块与 inode]
---

# 02 VFS 虚拟文件系统——超级块、inode、dentry 与 file

**摘要：**

在上一篇文章中，我们沿着 `open()` 到磁盘扇区走完了文件系统的分层，但真正让 ext4、XFS、NFS、procfs 这些完全不同的实现共享同一套系统调用的，是位于它们之上的虚拟文件系统。本文从一次 `open("/a/b/c")` 出发，拆开 VFS 的四个内存对象，分别是记录挂载上下文的超级块、承载元数据与操作入口的 inode、保存名字到 inode 映射的 dentry，以及代表一次打开会话的 file。我们沿着引用链走完路径解析、RCU-walk、权限检查、符号链接、挂载点跨越与 `openat2` 的约束，再说明 dcache、inode cache 与 page cache 三处缓存的账本和回收路径，最后用 `i_nlink`、`i_count`、`f_count` 三本账解释硬链接、删除未释放、`mmap` 占用、卸载失败，以及 `df` 与 `du` 对不上的现场现象。全文始终围绕一条从 fd 到磁盘扇区的引用链展开，把四张操作表、三处缓存与三条路径摆在同一条主线上，读完之后，你应当能把一个文件的全部引用关系与边界都说清楚，并在遇到路径、权限、卸载与空间问题时，知道该先查哪一层、该核对哪一本账。

## 从一次 open 到一条引用链：VFS 究竟统一了什么

在上一篇文章中，我为你详细讲解了从 [[Linux/文件系统与存储/01 文件系统的本质——从 open() 到磁盘扇区|文件系统的本质]]，你知道一次 `open()` 最终要把请求交到某个具体文件系统手里，但内核里同时存在 ext4、XFS、NFS、CIFS、tmpfs、procfs、overlayfs、FUSE 等上百种实现，它们描述磁盘布局的方式完全不同，VFS 必须先把这些差异收拢成一套所有实现都能填写的合同。

这份合同最初的动机来自 1980 年代的 Sun 工作站，那台机器上既要跑本地 UFS，也要跑网络文件系统 NFS，两套实现的数据结构、寻址方式甚至「文件是否存在」的语义都不一样，而 `open`、`read`、`write` 这些系统调用已经写死在代码里，任何一方的私有结构都无法直接塞进另一方的位置。

1985 年前后，SunOS 2.0 引入了 vnode（virtual node，虚拟节点）层，Sun 的工程师 Steve Kleiman 随后在 1986 年的 USENIX 会议上发表论文《Vnodes: An Architecture for Multiple File System Types in Sun UNIX》，把这套做法讲成了通用方案，也就是把文件在内核中的代表对象拆成与实现无关的公共外壳，以及外壳里指向具体实现的私有数据和操作表。

这套拆法的价值不在于结构有多精巧，而在于它把文件系统从一个内核内建的子系统，变成了一组可以按合同插拔的模块，此后新增一种文件系统不需要改动系统调用入口，只要填好合同里约定的那几组函数，就能接入整个内核。

Linux 从 1991 年诞生起就沿用了这个思路，到今天内核里登记的实现在一百种上下，本地盘有 ext4 与 XFS，网络有 NFS 与 CIFS，集群有 CephFS，内存里有 tmpfs 与 procfs，叠加层有 overlayfs，用户态还有 FUSE，如果没有 VFS 这层统一外壳，每一种实现都得自己实现一套系统调用分派。

**VFS 把「文件系统」从内核内建的子系统，变成了可以按合同插拔的模块，这个判断决定了后面所有对象的分工方式。**

VFS 的合同可以压缩成四个结构体和挂在上面的四张函数表，分别是 `struct super_block` 挂 `super_operations`、`struct inode` 挂 `inode_operations` 与 `file_operations`、`struct dentry` 挂 `dentry_operations`，以及 `struct file` 持有 `file_operations`，后文每一章都会回到这四张表上。

超级块记录一次挂载的上下文，它由挂载时通过 `sget` 一族函数创建，再调用具体文件系统的填充函数从磁盘读入超级块、初始化块大小与根目录，此后它就是该文件系统在内核里的驻外机构，直到卸载才销毁。

inode 承载一个文件的元数据与操作入口，磁盘上它是长期存在的实体，内存里则按需读入并进入 inode 缓存，内存 inode 与磁盘 inode 并不是一回事，磁盘 inode 是 ext4 或 XFS 各自的私有格式，而 procfs、tmpfs 这类没有磁盘后端的文件系统也会凭空构造一个内存 inode。

dentry 是名字到 inode 的映射记录，它属于纯内存对象，路径解析经过某个路径组件时创建，结果放进 dcache，内存紧张时可以被成批回收，磁盘上并没有与它一一对应的记录。

file 代表一次打开的会话，它由 `open()` 成功时分配，同一个文件被打开多次就有多个 file，它们各自保存偏移量与打开标志，但可以指向同一个 dentry 与 inode，直到最后一个引用被释放才销毁。

四个对象里，dentry 与 file 更接近会话与缓存，可以在内存里蒸发之后按需重建，而 super_block 与 inode 是账本的内存映像，回收之前必须保证脏状态已经落盘，这条分界线是理解后面一切回收行为的前提。

四个对象并不是并列的，它们串成一条从进程到磁盘的引用链，进程的 `files_struct` 里有一张 fd 数组，数组元素指向 `struct file`，file 里的 `f_path` 是一个由 `(vfsmount, dentry)` 组成的二元组，dentry 的 `d_inode` 指向 inode，inode 的 `i_sb` 再指回超级块。

这条链上有一个容易看漏的设计，就是 `struct file` 保存的是 dentry 而不是 inode 指针，打开一个文件等于把那个 dentry 钉住，路径解析的结果因此被这次打开固化了，`unlink()` 之后 dentry 可以从目录树上摘下来，却因为还挂在 file 上而不消失，这正是「删了文件空间却不释放」的结构基础。

在这四个对象旁边还挂着三处缓存，dcache 缓存「某个名字查到什么」，inode cache 缓存「这个文件对象本身」，page cache 缓存「文件内容的页」，它们分别以父 dentry 加名字、超级块加 inode 号、inode 的 `i_mapping` 加页偏移作为查找键。

三处缓存的回收路径完全不同，这是排查「内存被谁吃掉」时第一件必须分清的事，dcache 与 inode cache 属于可回收 slab，计入 `/proc/meminfo` 里的 `SReclaimable`，而 page cache 属于文件页，走页回收的 LRU 通道，关于脏页与回写的细节我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 那一篇里已经展开过。

你可以在进程中打开一个普通文件、一个管道和一个套接字，然后看一眼 `/proc/self/fd` 里的路径列，就能看到三类对象的差别。

```bash
$ ls -l /proc/self/fd
total 0
lrwx------ 1 root root 64 Dec 21 10:12 0 -> /dev/pts/0
lrwx------ 1 root root 64 Dec 21 10:12 1 -> /dev/pts/0
lrwx------ 1 root root 64 Dec 21 10:12 2 -> /dev/pts/0
lr-x------ 1 root root 64 Dec 21 10:12 3 -> /etc/hostname
lrwx------ 1 root root 64 Dec 21 10:12 4 -> 'pipe:[28413]'
lrwx------ 1 root root 64 Dec 21 10:12 5 -> 'socket:[28414]'
```

上面这段输出里，fd 3 指向一个有路径的普通文件，fd 4 与 fd 5 显示的是 `pipe:[28413]` 和 `socket:[28414]` 这样的伪路径，原因是管道挂在 pipefs 上、套接字挂在 sockfs 上，它们同样有 inode 与 `i_fop`，却不在任何可解析的目录树里，只能借 `/proc/<pid>/fd` 这类通道被间接看见。

这也解释了「一切皆文件」这句口号的真实边界，VFS 给管道、套接字、设备、伪文件系统发的是同一套结构身份与操作表，而不是同一个名字空间，`read()` 这个入口对全部实现一致，可它的承诺完全由具体实现裁剪，普通文件的 `read()` 返回 0 表示文件尾，套接字的 `read()` 返回 0 表示对端关闭，而 `/proc` 下某些文件的两次读取可以返回不同内容。

判断一个对象是不是文件，看的是它有没有 inode 与 `file_operations`，而不是它有没有名字、能不能 `seek`，`fstat` 能看到 `S_IFIFO` 与 `S_IFSOCK` 以及 inode 号，这比「路径上是否存在一个普通文件」更能说明 VFS 的抽象边界。

把四个对象、三处缓存与引用链画在一张图上，你就能先建立一个全景，后面每一章都只是往这张图里填细节。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    FD["fd 表：files_struct 数组"] --> F1["struct file #1<br/>f_pos 与 f_flags"]
    FD --> F2["struct file #2<br/>f_op 指向具体文件系统"]
    F1 --> D1["dentry /data/report.log"]
    F2 --> D2["dentry /backup/report.log"]
    D1 --> I["struct inode<br/>i_nlink 与 i_count"]
    D2 --> I
    I --> SB["struct super_block<br/>s_op 与 s_root"]
    I -.-> PC["page cache<br/>i_mapping 指向 address_space"]
    D1 -.-> DC["dcache<br/>按父 dentry 与名字哈希"]
    I -.-> IC["inode cache<br/>按 sb 与 ino 哈希"]

    classDef proc fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef obj fill:#50fa7b,stroke:#69ff47,color:#282a36
    classDef cache fill:#8be9fd,stroke:#6be5fd,color:#282a36
    class FD,F1,F2 proc
    class D1,D2,I,SB obj
    class DC,IC,PC cache
```

如上图所示，实线是对象之间的引用，虚线表示登记在缓存里，后者与引用计数无关，一个未被引用的 dentry 恰恰以计数为 0 的状态挂在 LRU 上等着被回收，如果缓存也持有引用，缓存就永远不会失效。

接下来，我们就沿着这条链最左边的一次路径解析开始，看看一个字符串名字是怎样一段一段变成 inode 的，以及在缓存命中和缓存失效这两条路上，内核分别做了什么。

## 路径解析：一个名字如何逐段变成 inode

当你调用 `open("/a/b/c", O_RDONLY)` 时，VFS 的第一个实质动作不是打开文件，而是把路径拆成 `/`、`a`、`b`、`c` 四段，在 `fs/namei.c` 里沿着目录树逐段查找，入口是 `path_openat`，主干几十年没有变过，变的是每一步的同步策略。

解析的起点由 `path_init` 决定，绝对路径从进程的 root 出发，`chroot` 改的就是这个 root，相对路径从当前工作目录 cwd 或者 `openat()` 传入的目录 fd 出发，所以 `chdir()` 影响的是后续相对路径解析的基准，对已经打开的 fd 毫无影响。

每一段的处理都是同一套流程，先拿「父 dentry 加名字」去 dcache 的哈希表里查，命中就拿到对应的 dentry，未命中再调用具体文件系统的 `i_op->lookup` 去读目录数据，把名字对应的 inode 号翻译成内存 inode，再把结果包装成 dentry 放回缓存。

快路径之所以快，是因为从 Linux 2.6.38 开始，路径解析引入了 RCU-walk，整个遍历只持 RCU 读锁，查哈希时调用 `__d_lookup_rcu`，拿到的 dentry 不增加引用计数，只在最后真正要使用它时才加引用，读取过程中依靠每个 dentry 的 `d_seq` 序列计数做校验，前后两次读到的序号一致才认这次查找有效。

如果中途发现有人正在并发改名、需要睡眠、或者需要发起磁盘 IO，RCU-walk 会返回 `-ECHILD` 并从起点退回加锁的 ref-walk 重来一遍，这段设计把读路径的扩展性做上去了，代价是几乎每个路径组件处理的函数都要写 RCU 与加锁两版，文件系统回调也必须遵守「RCU 模式下不得睡眠」的纪律。

慢路径真正读目录的那一步是 `lookup_slow`，它持父目录的 `i_rwsem` 调用文件系统的 `i_op->lookup`，把目录数据读进页缓存、按名字匹配出 inode 号，再让文件系统把结果包装成 dentry 返回，这就是 dcache 的填充入口。

填充时通常调用 `d_splice_alias` 而不是简单的 `d_add`，因为同一个 inode 可能已经有别名 dentry，硬链接与 NFS 都会造成这种局面，`d_splice_alias` 会检查已有别名并把新 dentry 拼接过去，避免同一个目录被表示成两棵互不相认的 dentry 树。

对于网络文件系统这类远端实现，VFS 还会调用 `dentry_operations` 里的 `d_revalidate` 询问「这个缓存结果现在还准吗」，它返回 1 表示有效、返回 0 表示失效需要重新查、返回 `-ECHILD` 表示在 RCU 模式下没法回答、请退回加锁模式重来，这个契约决定了 NFS 客户端能否及时看到服务器上已经发生的删除与改名。

拿到 dentry 之后，路径解析要做一个叫 `step_into` 的动作，它负责处理三种会把解析带到别处的结构，挂载点、符号链接和自动挂载，这也是路径从来不是单靠 dentry 表达的原因，内核里真正表示一个路径位置的是 `(vfsmount, dentry)` 二元组。

挂载的意义在于把一棵新树嫁接到某个 dentry 上，`struct mount` 记录着「我的根是谁、我挂在哪」，当解析走到挂载根再遇到 `..` 时，`follow_dotdot` 会先用 `mount_lock` 确认这条挂载关系，然后跳到挂载点所在的父树，而不是回到被挂载文件系统内部的父目录。

这个规则是容器根文件系统、`chroot` 与 `pivot_root` 能工作的基础，也是「删掉挂载点目录之后为什么 `..` 还能走出去」这类怪现象的来源，挂载点 dentry 即使被 unhash，mount 结构仍然记得它，命名空间再叠一层之后，同一个 dentry 在不同 mount namespace 里还能挂着完全不同的内容。

符号链接的处理是重新解析，而不是指向 inode 的另一种指针，符号链接本身是一个内容为路径字符串的小文件，解析到它时内核读取这段字符串，把当前基准换成链接目标，再从目标开始重新走一遍，相对链接的基准是链接所在的目录，而不是进程的 cwd。

这条路上有两个边界值得记住，一是单次解析最多跟随 40 层符号链接，超过就返回 `ELOOP`，用来防止 `a` 指向 `b`、`b` 又指向 `a` 的环把内核拖死，二是 `/proc/self/fd/N`、`/proc/self/cwd` 这类 magic link 的目标不是字符串而是内核直接给出的 dentry 与 mount，走的是 `nd_jump_link` 通道，省掉了拼字符串再解析的过程。

权限检查同样发生在解析过程中，而不是只在最后一步，每走过一个中间目录，内核都要问一次这个进程能不能穿过它，对应的权限位是目录的 `x`，在内核里叫 `MAY_EXEC` 的搜索权限，而不是 `r` 的列举权限，所以一个权限为 711 的目录可以被穿过却无法列出内容。

末段的检查则按打开的意图决定，读、写、追加、创建各自要看不同的位，带 `O_CREAT` 时还要额外检查父目录的写权限与搜索权限，两类检查最终都汇总到 `inode_permission`，它先做属主、属组、其他人三段通用判断，再把决定权交给文件系统的 `i_op->permission`，ACL 与安全模块就挂在这里，完整的权限版图我在 [[Linux/文件系统与存储/10 文件系统的安全边界——权限、ACL 与 Capabilities|文件系统的安全边界]] 那一篇里讲过。

现场排查权限与路径问题时，`namei -l` 是最好的入口，它会把路径逐级展开，列出每一段的属主、权限与最终结果，你能一眼看出到底是哪一级目录挡住了你。

```bash
$ namei -l /srv/app/conf/app.yaml
f: /srv/app/conf/app.yaml
drwxr-xr-x root root /
drwxr-xr-x root root srv
drwx------ app  app  app
drwxr-xr-x app  app  conf
-rw-r----- app  app  app.yaml
```

上面这段输出里，`/srv/app` 的权限是 `drwx------`，只有属主 `app` 能穿过，如果调用者不是 `app` 也不是 root，那么解析到这一段就会以 `EACCES` 失败，根本走不到最后那个 `-rw-r-----` 的文件，这就是「目标文件权限看着没问题却打不开」的常见原因。

讲到这里，你会发现路径解析里的每一个优化都在缓存与一致性之间做交换，快路径相信 dcache 的结论，慢路径用文件系统的回调去修正它，符号链接与挂载点让「路径」不再是树上的一个静态节点，而是一次带着起点的动态遍历。

一个反复探测不存在文件的应用，还会大量用到负项 dentry，也就是 `d_inode` 为空、名字在目录里被确认为不存在的那类缓存项，它让下一次同样的查找直接返回 `ENOENT`，不必再去读目录，代价是扫描型负载会在缓存里留下海量负项。

下面这张图把路径解析的主干与两条分岔放在一起，你可以对照着看 RCU 快路径、慢路径与 `step_into` 各自的位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["path_init：确定起点<br/>root、cwd 或 dirfd"] --> B["walk_component：处理一段名字"]
    B --> C{"RCU 模式查 dcache<br/>__d_lookup_rcu"}
    C -->|"命中且 d_seq 校验通过"| D["拿到 dentry，暂不加引用"]
    C -->|"未命中或校验失败"| E["ref-walk 逐级加锁取引用"]
    E --> F["lookup_slow：持父目录 i_rwsem<br/>调 i_op->lookup 读目录"]
    F --> G["d_revalidate：问实现缓存是否有效"]
    G -->|"有效"| H["step_into：处理挂载点与符号链接"]
    G -->|"失效"| F
    D --> H
    H --> P{"还有下一段吗"}
    P -->|"是"| Q["中间目录检查 MAY_EXEC<br/>失败返回 EACCES"]
    Q --> B
    P -->|"否"| R["末段按打开模式检查权限"]
    R --> S["vfs_open：分配 struct file<br/>f_op 取 inode->i_fop"]
    S --> T["安装 fd，返回给用户态"]
    C -.->|"需要睡眠或 IO"| X["返回 ECHILD，退回慢路径"]
    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef fast fill:#50fa7b,stroke:#69ff47,color:#282a36
    classDef slow fill:#ffb86c,stroke:#ffb86c,color:#282a36
    class A,B,D,H,P,Q,R,S,T step
    class C fast
    class E,F,G slow
    class X slow
```

从上图不难看出，路径解析的大部分时间并不花在磁盘上，而是花在 dcache 的哈希查表与序列号校验上，只有缓存缺失或校验失败时才会走到 `lookup_slow`，所以「同一台机器上同一个应用启动速度差几倍」的差别，很多时候不在 CPU，而在 dcache 的初始温度。

路径解析还有一个长期存在的安全问题，就是检查的时候是一个东西，使用的时候变成了另一个东西，典型场景是上传目录里先用 `stat()` 确认某个路径是普通文件，再 `open()` 去读，两步之间攻击者把名字换成指向 `/etc/shadow` 的符号链接，这就是 TOCTOU 时间差攻击。

Linux 5.6 引入的 `openat2()` 把解析约束做成了显式参数，这些约束在查找过程中逐步生效，越界的瞬间就失败，而不是打开之后再检查，于是检查与使用被压进了一次解析之内。

```c
/* 目录 fd 加相对路径加显式约束，是目前防 TOCTOU 的常用组合 */
int dirfd = open("/srv/uploads", O_PATH | O_DIRECTORY | O_CLOEXEC);
struct open_how how = {
    .flags   = O_RDONLY,
    .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS,
};
int fd = syscall(SYS_openat2, dirfd, "2026/report.pdf", &how, sizeof(how));
```

这段代码里，`RESOLVE_BENEATH` 让 `..` 无法把解析带出 `/srv/uploads`，`RESOLVE_NO_SYMLINKS` 让中途被换成符号链接的名字直接失败，两者合起来消掉了「检查后替换」的窗口，而 `RESOLVE_NO_XDEV` 拒绝跨越挂载点、`RESOLVE_NO_MAGICLINKS` 拒绝 `/proc/self/fd` 这类跳板、`RESOLVE_IN_ROOT` 把起始目录当作 `/`。

5.12 内核还补了 `RESOLVE_CACHED`，它只接受全程命中缓存的解析，否则直接返回 `EAGAIN`，让热路径可以避免被慢路径上的磁盘 IO 阻塞，把「这次解析是否会睡眠」变成调用方可以选择的策略。

下面这张小表把几个常用标志的拒绝对象放在一起，方便你在写目录 fd 相关代码时按需组合。

| 标志 | 拒绝什么 | 对应的问题 |
| --- | --- | --- |
| `RESOLVE_NO_XDEV` | 跨越任何挂载点 | 用挂载把路径引到别的文件系统 |
| `RESOLVE_NO_MAGICLINKS` | magic link | 借 `/proc/self/fd` 之类跳板逃逸 |
| `RESOLVE_NO_SYMLINKS` | 任何符号链接 | 符号链接替换 |
| `RESOLVE_BENEATH` | 路径逃出起始目录 | 用 `..` 或绝对链接向上穿越 |
| `RESOLVE_IN_ROOT` | 把起始目录当作 `/` | 容器内的根目录约束 |
| `RESOLVE_CACHED` | 需要走慢路径的解析 | 热路径被磁盘 IO 阻塞 |

这张表的用法不是把所有标志一路打开，而是先确定「我信任的起点是什么」，再决定允不允许符号链接、允不允许跨挂载点，把一个目录 fd 当基准，等于把信任起点固化成一个内核对象，而不是一串随时可能被重新解释的字符。

这里还有一个容易混淆的细节，`RESOLVE_BENEATH` 遇到绝对路径的符号链接时会直接拒绝，因为它可能把解析带出起始目录，而 `RESOLVE_IN_ROOT` 会把绝对链接重新解释成相对于起始目录的路径，继续在约束范围内解析，所以容器运行时通常更偏好后者，它既能限制逃逸，又不会破坏镜像里大量使用绝对链接的现状。

接下来，我们把路径解析里最常被查、也最容易被误解的那部分单独拿出来看，也就是 dentry 与 dcache，因为「为什么目录里删了文件却还能被找到」「为什么缓存会吃掉几十 GB 内存」这类问题的答案，全都藏在这层缓存的组织方式里。

## dentry 与 dcache：名字缓存的账怎么记

`struct dentry` 对应路径里的一个组件，它只记三样东西，父 dentry、名字以及解析结果，解析结果要么指向某个 inode，要么明确表示这里什么都没有，名字通常内联在结构体里的 `d_iname` 数组中，x86-64 上 32 字节以内的短名字不用额外分配内存。

这个内联细节决定了几百万小文件场景下的内存量级，一个 dentry 连同内联名字大约两百字节上下，再加上每个文件一份 inode 缓存，百万级文件树的元数据缓存很容易吃到几百 MB 甚至上 GB。

更完整地看，`struct dentry` 的关键字段包括 `d_parent` 指向父目录、`d_name` 保存名字、`d_inode` 指向解析结果、`d_iname` 内联短名字、`d_lockref` 里的引用计数、`d_seq` 序列计数、`d_alias` 把同一个 inode 的多个别名串起来，以及 `d_op` 指向 `dentry_operations`。

```c
/* include/linux/dcache.h，节选并简化，仅保留与本文相关的字段 */
struct dentry {
    unsigned int          d_flags;      /* 是否负项、是否挂载点等状态位 */
    seqcount_spinlock_t   d_seq;        /* 无锁读时校验并发修改的序列号 */
    struct hlist_bl_node  d_hash;       /* 挂在 dcache 哈希桶里的节点 */
    struct dentry        *d_parent;     /* 父目录的 dentry */
    struct qstr           d_name;       /* 名字的哈希值与长度 */
    struct inode         *d_inode;      /* 解析结果；负项时为空 */
    struct lockref        d_lockref;    /* 引用计数与自旋锁 */
    struct list_head      d_child;      /* 兄弟 dentry 的链表 */
    struct list_head      d_subdirs;    /* 子 dentry 的链表 */
    struct list_head      d_alias;      /* 同一个 inode 的别名链 */
    const struct dentry_operations *d_op;
    struct super_block   *d_sb;
    unsigned char         d_iname[DNAME_INLINE_LEN]; /* 内联短名字 */
};
```

上面这段结构里，最值得你把注意力放上去的是 `d_inode`、`d_lockref` 与 `d_seq` 三个字段，它们分别对应「这个名字指向谁」「现在有多少人拿着它」「读取时有没有人同时改过它」这三个问题，dcache 的所有并发技巧都是围绕这三个问题展开的。

dentry 在生命周期里会经历四种身份，现场排查时的许多困惑来自把这四种状态混为一谈，第一种是正被引用，`d_lockref.count` 大于 0，有 file、有子 dentry 或者路径解析正拿着它。

第二种是仅在缓存，引用计数为 0，挂在超级块的 LRU 链上，仍参与哈希查找，随时可以被回收，dcache 的命中率主要靠这批对象撑起来。

第三种是负项，也就是 `d_inode` 为空、名字在目录里被确认为不存在，它同样参与哈希、同样有父与名字，价值在于把「没有」这个结论缓存住。

第四种是已 unhash，被 `d_delete` 或者父目录变化摘出了哈希表，不再能被新查找命中，但只要还有引用就不释放，等最后一个持有者放手。

这四种身份之间的转换，可以用下面这张状态图串起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> 仅在缓存: lookup 成功并放入 dcache
    仅在缓存 --> 正被引用: file 打开或子 dentry 持有
    正被引用 --> 仅在缓存: 引用归零，挂回 LRU
    仅在缓存 --> 负项: d_delete 且 inode 释放
    负项 --> 正被引用: 再次 lookup 命中或重建
    仅在缓存 --> 已unhash: 删除、改名或父目录变化
    正被引用 --> 已unhash: d_delete 只摘哈希
    已unhash --> [*]: 最后一个引用释放
    仅在缓存 --> [*]: shrinker 回收
```

从上图不难看出，缓存回收并不需要对象「正在被使用」，恰恰相反，只有引用归零的 dentry 才会进入可回收的 LRU，而一旦名字被删除或父目录发生变化，dentry 会先被 unhash 退出查找序列，再在最后一个引用释放后销毁。

dcache 要同时满足「读极快」与「改正确」，靠的是三层锁与序列计数，第一层是哈希桶锁，dentry 按父 dentry 与名字散列到桶里，插入与摘除时持桶锁。

第二层是每个 dentry 自己的 `d_seq` 序列计数，RCU 读路径取一次序号、读内容、再取一次序号校验，不一致就说明期间有人改过，退回慢路径重来，这就是你看到 `__d_lookup_rcu` 里反复检查序列号的原因。

第三层是一把全局的 `rename_lock` 序列锁，它只在改名与路径反查时参与，`d_path`、`getcwd` 与 `/proc/<pid>/cwd` 都靠它保证调用方看到的父子关系不是改名进行到一半的中间态，挂载点的穿越还需要 `mount_lock`，因为「这个 dentry 是不是某个挂载的根」记在 mount 结构上而不是 dentry 上。

`dentry_operations` 里其余几个方法也各有专主，`d_hash` 与 `d_compare` 用于自定义名字的散列与比较，大小写不敏感的文件系统必须在这里接管，否则 dcache 会把 `README` 与 `readme` 当成两个名字，`d_delete` 在名字被删除时被调用，网络文件系统用它把 dentry 转成负项以便下次再向服务器确认，`d_prune` 在缓存要回收一个未被引用的 dentry 时给出「别急着扔」的机会，`d_manage` 则服务于 autofs 一类自动挂载。

负项缓存的意义常被低估，一个反复探测配置文件是否存在的应用，第一次 `open()` 要走完整路径查找并真实读一次目录，此后每次命中负项、直接返回 `ENOENT`，成本降到与命中正项同级。

代价是负项也要占内存，并且会随着「扫描未命中」的负载迅速膨胀，遍历一棵大目录树时，每一级未命中的名字都会留下一条负项，`/proc/sys/fs/dentry-state` 里的 `nr_negative` 与 `nr_dentry_negative` 就是为这类场景准备的观测字段。

```bash
$ cat /proc/sys/fs/dentry-state
1183402 932104 45 0 28611 29102

$ sudo slabtop -o -s c | head -5
 Active / Total Objects (% used)    : 2143210 / 9876543 (21.7%)
 OBJS  ACTIVE  USE OBJ SIZE  SLABS OBJ/SLAB CACHE SIZE NAME
 3810234 2103221 55%   0.19K  95102       40    380408K dentry
 1204567 1204567 100%  0.66K  20102       60    803928K inode_cache
```

上面 `dentry-state` 的六个数字依次对应总 dentry 数、未被引用数、年龄上限、回收需求、负项数与总负项数，不同内核版本的字段语义略有差异，但读法是一致的：总数减去未引用数就是正被钉住的缓存，负数项占比过高说明缓存正在被「不存在的名字」污染。

`slabtop` 里 `dentry` 那一行的 `OBJ SIZE` 是估算内存最直接的一手数据，它反映的是编译配置与架构下的真实结构体大小，比任何文档里的数字都可靠，而 `inode_cache` 与 `ext4_inode_cache` 同时存在并不矛盾，前者是通用 inode 对象，后者是 ext4 把私有结构与 VFS inode 放在同一块分配里的容器。

回收由 slab 的 shrinker 机制驱动，现代内核的做法是按超级块注册一个 shrinker，每个 `super_block` 在 `s_shrink` 里挂一个回调，`super_cache_scan` 同时处理两件事，先按 dentry 的 LRU 回收未被引用的 dentry，再回收 inode 缓存。

这种按超级块收缩的设计比早期的全局 dentry 与 inode shrinker 更精细，因为一台机器上哪个文件系统占了多少缓存、该优先挤谁，只有超级块这一级才说得清，早期那种全局计数器会在多文件系统混布时把压力算错。

回收的代价并不对称，干净且无引用的 dentry 可以直接扔掉，代价近乎为零，脏 inode 要先回写，inode 上有页缓存时还要先处理页，于是「内存紧张导致路径解析变慢」这类现象的机制就清楚了，回收器为了腾内存把刚缓存的目录 dentry 挤掉，接下来的 `open()` 只能重新读目录。

`/proc/sys/vm/vfs_cache_pressure` 控制回收倾向，默认值是 100，调大意味着内核更愿意回收 dentry 与 inode 缓存、把内存让给页缓存，调小则相反，缓存留得更久，把它设成 0 是危险的玩法，内核会因此几乎不回收这两类对象，极端情况下内存压力全部转嫁给页缓存与匿名页，可能引发 OOM，上游文档也明确提示过这个风险。

手工清缓存用 `drop_caches`，写 1 清页缓存、写 2 清可回收 slab、写 3 两者都清，它是排查与测试工具，不是运维手段，清完之后所有热路径都要重新灌缓存，业务延迟会有一段可见的抖动，这一点我在 Page Cache 那一篇里也提醒过。

理解了名字这一层的账本，我们再把视角抬到文件对象本身，看看超级块与 inode 这两个「账本的正本」在内存里究竟保存了什么，以及它们如何与磁盘上的格式解耦。

## 超级块与 inode：文件系统在内存里的正本

`mount -t ext4 /dev/sdb1 /data` 在内核里的第一个实质动作，是创建一个 `struct super_block`，再调用 ext4 注册的填充函数从磁盘读入超级块、初始化块大小与根目录，此后这个对象就是该文件系统在内核里的驻外机构。

超级块里最要紧的字段包括 `s_dev` 记住块设备、`s_blocksize` 记住块尺寸、`s_root` 指向根目录的 dentry、`s_inodes` 挂着这个文件系统上所有内存 inode、`s_op` 指向 `super_operations`，以及一把名为 `s_umount` 的读写信号量负责仲裁挂载、卸载与冻结。

```c
/* include/linux/fs.h，节选并简化 */
struct super_block {
    dev_t                     s_dev;        /* 块设备号，伪文件系统用自己的编号 */
    unsigned long             s_blocksize;  /* 本文件系统的块大小 */
    struct dentry            *s_root;       /* 根目录 dentry */
    struct list_head          s_inodes;     /* 所有 inode 的链表 */
    const struct super_operations *s_op;    /* 文件系统级操作表 */
    struct shrinker          *s_shrink;     /* 按超级块注册的缓存回收器 */
    struct rw_semaphore       s_umount;     /* 卸载与冻结的仲裁锁 */
    atomic_t                  s_active;     /* 活跃引用计数 */
    /* ... s_id、s_fs_info、s_flags、s_mount_opt 等 */
};
```

上面这张结构里，`s_op` 指向的 `super_operations` 是一张方法尽量少的表，因为它被调用的频率远低于文件级操作，典型成员有分配与销毁 inode 的 `alloc_inode` 和 `destroy_inode`、脏 inode 回写时的 `write_inode`、inode 要从缓存移除时的 `evict_inode`、卸载最后一刻的 `put_super`、以及 `statfs` 这类全局查询。

这里有一个常见误解需要纠正一次，老资料里写「同一个分区挂载两次会产生两个互不相识的超级块，导致数据损坏」，在带块设备的现代内核上，挂载路径会先按设备在超级块哈希里查找，已有则复用同一个 `super_block`、只是新增一个挂载点，两个路径共享同一份 inode 缓存与页缓存，真正会分裂状态的是同一块设备被两台机器同时挂载。

卸载失败的原因则散在引用链上，只要有人在挂载点上留着 cwd 或 root、有文件还处于打开或 `mmap` 状态、`s_active` 尚未归还、或者挂载点下面还压着别的挂载，`umount` 就会报 `device is busy`，判定逻辑在 `may_umount_tree` 与 `path_has_submounts` 里逐条核对。

```bash
$ umount /data
umount: /data: target is busy.
$ fuser -vm /data
                     USER        PID ACCESS COMMAND
/data:               root       1421 ..c.. bash
                     app        2388 ..c.. java
$ lsof +D /data | head -3
COMMAND  PID USER   FD   TYPE DEVICE SIZE/OFF  NODE NAME
java    2388 app    17w   REG  253,1  1048576 524291 /data/app.log
```

上面三条命令分别从「谁把它当成工作目录或根目录」「谁打开了里面的文件」两个方向排查，`fuser -vm` 里的 `..c..` 标记表示当前工作目录，`lsof +D` 则把目录下所有打开的文件列出来，现场「到底谁在用这个盘」的排查查的正是这些引用。

唯一能绕开这套核查的是惰性卸载 `umount -l`，它对应 `MNT_DETACH`，先把它从命名空间里摘掉，等引用自然归零之后再真正销毁，代价是此后一段时间里 `df` 与 `mount` 的显示会与实际不一致。

inode 是 VFS 对文件的统一代表，也是四个对象里字段最多、脏得最慢的一个，对它最要紧的认知是内存 inode 不等于磁盘 inode，磁盘 inode 是 ext4、XFS 各自的私有存储格式，挂载与访问时被翻译进内存 inode，而 procfs、tmpfs 这类根本没有磁盘 inode 的文件系统，也会凭空构造一个内存 inode 交差。

```c
/* include/linux/fs.h，节选并简化，字段顺序与原结构略有出入 */
struct inode {
    umode_t               i_mode;      /* 文件类型与权限位 */
    kuid_t                i_uid;       /* 属主；i_gid 同理 */
    unsigned long         i_ino;       /* 在本 super_block 内唯一 */
    atomic_t              i_count;     /* 内存引用：多少对象正持有它 */
    unsigned int          i_nlink;     /* 目录里还有几条名字指向它 */
    struct super_block   *i_sb;
    struct address_space *i_mapping;   /* 页缓存里的地址空间 */
    const struct inode_operations *i_op;
    const struct file_operations  *i_fop;
    struct list_head      i_dentry;    /* 别名链：哪些 dentry 指向它 */
    struct rw_semaphore   i_rwsem;     /* 目录级并发控制的主力 */
    atomic_t              i_writecount;/* 写打开与可写映射的计数 */
    u64                   i_generation;/* 给文件句柄用的世代号 */
};
```

这张表里最需要分清的是 `i_op` 与 `i_fop` 两张操作表的分工，`i_op` 管「对文件结构本身的动作」，比如 `lookup`、`create`、`mkdir`、`unlink`、`rename`、`permission`、`get_link`，而 `i_fop` 管「对文件内容的动作」，比如 `read_iter`、`write_iter`、`llseek`、`mmap`、`fsync`。

`open()` 走到最后一步时，正是把 `i_fop` 拷进新建的 `struct file` 的 `f_op`，此后这个 file 上的所有读写都通过它分派，同一个函数指针槽位在 ext4 里指向经过页缓存与块层的实现，在 procfs 里指向当场拼出一段内存文本的实现，在 FUSE 里指向把请求打包发给用户态守护进程的实现，外壳相同，内核不同。

还有几个容易忽略的字段决定了现场症状，`i_writecount` 记录着有几个写者，写打开与可写 `mmap` 都算，`exec` 前要先做 `deny_write_access`，于是「二进制文件正被写入或可写映射时执行会报 `ETXTBSY`」这条古老报错有了机制解释。

`i_generation` 是给 NFS 这类需要跨机文件句柄的实现用的，文件删除后 inode 号会被复用，单靠 `i_ino` 无法判断句柄是否已经陈旧，`i_rwsem` 则是目录级并发控制的主力，创建、删除、改名以及真正读目录的 `lookup` 都在这把锁下串行化。

硬链接是 inode 这一层最容易被讲成「另一个文件」的概念，而它的机制其实只有一句，`link()` 在父目录的数据里新增一条「名字到既有 inode 号」的映射，然后把 `i_nlink` 加一，没有数据复制，没有新 inode，甚至没有新的元数据块。

内存里的表现是，同一个 inode 的 `i_dentry` 别名链上挂着多个 dentry，每个 dentry 都有各自的父目录与名字，`d_alias` 把它们串起来，所以「一个 inode 被多个 dentry 引用」不是异常，而是硬链接的常态，反过来「一个 inode 只有一个 dentry」才是特例。

**硬链接不是复制文件，而是给同一个 inode 多挂一个名字，这也是 `i_nlink` 必须独立成账的原因。**

到这一步，我们可以把贯穿全篇的三本账正式拿出来对齐，`i_nlink` 是磁盘上的名字账，记录目录里还有几条目录项指向这个 inode，`i_count` 是内存里的持有账，记录有多少对象正持有这个 inode 对象，而 `f_count` 是 file 对象自己的引用账，记录有多少个 fd、VMA 或者内核路径正持有这次打开。

| 账本 | 记的是什么 | 谁增加它 | 什么时候归零 |
| --- | --- | --- | --- |
| `i_nlink` | 目录里还剩几条名字 | `link()` 与文件创建 | 最后一个名字被删除 |
| `i_count` | 多少内存对象持有 inode | dentry、file、查找路径 | 所有持有者释放引用 |
| `f_count` | 多少个引用持有这次打开 | `open()`、`dup()`、`fork()`、VMA | 最后一个引用关闭或释放 |

上表里的三个数字不同组合，正好解释了三种现场情况，`i_nlink` 大于 1 说明还有硬链接别名，`i_nlink` 为 0 而 `i_count` 大于 0 说明名字都删光了但还有打开者或缓存持有者，只有 `i_nlink` 为 0 且 `i_count` 也为 0 时，VFS 才会调用 `evict_inode` 让文件系统释放数据块、页缓存与元数据，这个结算过程我会在最后一章展开。

inode 缓存用「超级块加 inode 号」做哈希键，这个键的设计本身就说明了 `i_ino` 的语义边界，它只在一个文件系统内部唯一，跨文件系统没有意义，查找流程是先哈希后磁盘，命中则引用计数加一直接返回。

未命中时调用文件系统的读入路径新建一个 inode，先以 `I_NEW` 状态插入哈希占位，同一 inode 的并发访问者会在 `wait_on_inode` 上排队，填充完成后再清掉标记唤醒等待者，这种「先占位再填充」的顺序是为了防止两个进程同时为同一个 inode 各建一份内存对象，那会造成两份缓存、两份脏状态，写回时互相覆盖。

inode 引用归零后并不立刻销毁，而是挂到所属超级块的 LRU 上等待内存压力，真到要回收时也不是无条件释放，脏 inode 必须先回写，有页缓存挂在上面的要先按文件系统语义处理，`evict_inode` 里通常会先做 `truncate_inode_pages_final`，所以 inode 缓存的收缩从来不是「释放内存」这么单纯，它会把 IO 一起带进来。

继续往下走之前，我们还需要把视角落到最贴近应用的一层，也就是 `struct file`，因为进程拿到的 fd、多线程共享的偏移量、`dup()` 与 `fork()` 的差别、以及 `close()` 到底做了什么，答案都在这张结构里。

## file 与会话状态：为什么每次打开都要一份新对象

**`struct file` 代表一次打开，而不是一个文件，`f_pos` 属于这次打开而不是文件本身。** 它是四个对象里最少被谈论、却在排障时最常被间接观测到的一个，同一个文件被打开十次就有十个 `struct file`，每个都有独立的状态。

```c
/* include/linux/fs.h，节选并简化 */
struct file {
    struct path          f_path;      /* (vfsmount, dentry)：打开时把路径钉住 */
    struct inode        *f_inode;    /* 缓存自 f_path.dentry->d_inode */
    const struct file_operations *f_op; /* 安装后不可替换 */
    atomic_long_t       f_count;     /* 引用计数：fd、fork、mmap 都算 */
    unsigned int        f_flags;     /* 打开时的 O_* 标志 */
    fmode_t             f_mode;      /* 读、写、追加等模式 */
    loff_t              f_pos;       /* 当前偏移，也就是会话状态的核心 */
    struct mutex        f_pos_lock;  /* 共享 file 上更新 f_pos 时的互斥 */
    struct address_space *f_mapping; /* 等于 f_inode->i_mapping */
    /* ... f_cred、f_owner、f_version、f_security、f_ra 等 */
};
```

这张结构里，`f_pos` 的存在就是「打开两次各自独立」的全部原因，它属于 file 而不属于 inode，所以两个进程打开同一个文件各有各的偏移，反过来 `fork()` 出来的子进程复制的是 fd 表项，父子指向同一个 `struct file`，于是共享偏移，父子进程往同一个日志文件顺序写时写入位置会互相推进，这正是很多人第一次写多进程日志时的困惑来源。

`f_path` 存的是 dentry 而不是 inode，是前面强调过的那处间接，它让打开这个动作在路径解析之上多钉了一层，即便路径上的目录被改名、被删除，已打开的文件仍然通过 dentry 指向正确的 inode，读写不受影响，副作用就是「删了但不释放」。

操作表的世界到这里才真正展开，四个对象各挂一张表，`super_operations` 管整个文件系统级别的动作，`inode_operations` 管目录项与 inode 结构的增删改查，`dentry_operations` 管缓存的有效性判断与哈希比较，`file_operations` 管一次打开之后的内容级动作。

这四张表最值得记住的一点是，每一层都可以被具体实现接管，而且接管的粒度是方法级的，一个文件系统可以只填 `read_iter` 与 `write_iter`，其余全部留空，VFS 会用默认助手补齐一部分，剩下的调用会返回 `EINVAL`、`ENOSYS` 或 `EOPNOTSUPP`，所以「某种操作不支持」在 VFS 里不是一个统一的错误码，而是那张表上那个槽位没有人填。

以 `file_operations` 为例，现代内核的读写入口是 `read_iter` 与 `write_iter`，参数是一个描述这次 IO 上下文的 `kiocb` 和一个描述用户缓冲区的 `iov_iter`，这组接口取代了老的 `read` 与 `write`，是为了让一次调用可以携带多个不连续的缓冲区，并让异步 IO 有统一的载体。

```c
/* 节选一个块文件系统的 file_operations 骨架 */
static const struct file_operations ext4_file_operations = {
    .llseek      = ext4_llseek,
    .read_iter   = ext4_file_read_iter,
    .write_iter  = ext4_file_write_iter,
    .open        = ext4_file_open,
    .release     = ext4_release_file,
    .fsync       = ext4_sync_file,
    .mmap        = ext4_file_mmap,
    .fallocate   = ext4_fallocate,
    .remap_file_range = ext4_remap_file_range,
};
```

上面这张表里的方法可以按语义分成三组，`open` 与 `release` 是成对的会话钩子，`read_iter`、`write_iter`、`llseek`、`mmap` 是内容级动作，`fsync` 与 `fallocate` 负责持久化与空间管理，需要注意的是 `release` 只在最后一个引用消失时调用一次，而 `flush` 在每次 `close()` 时都会调用，两者不可混用。

`llseek` 决定 `lseek()` 能做什么，普通文件用 `generic_file_llseek`，管道与套接字用 `noop_llseek`，有些伪文件系统干脆返回 `ESPIPE`，`mmap` 决定内存映射能不能建立，它背后还会牵出 `vm_operations_struct` 与 `address_space_operations` 两张表。

这里还有一条纪律在文档里写得很清楚却常被忽视，`f_op` 一旦装进 fd 表就不能再替换，内核只允许文件系统在 `open` 回调里替换 `f_op`，因为此刻 file 还没被任何其他线程看见，overlayfs 就这么做，它在打开时把自己的 `ovl_*` 实现换上去，后续读写再转发到真实底层文件，而一旦安装完成，替换就是竞态。

把四张表串起来看一次 `read()`，真正的分派路径是 `vfs_read` 先检查权限、再调用 `f_op->read_iter`，对于缓冲 IO，ext4 与 XFS 的 `read_iter` 最后都会收敛到同一个 `filemap_read` 里查页缓存，日志与目录文件则可能走完全不同的实现。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["read(fd, buf, 4096)"] --> B["VFS：fd 表取 struct file<br/>security_file_permission 复查"]
    B --> C["vfs_read：调用 f_op->read_iter"]
    C --> D["ext4_file_read_iter"]
    C --> E["xfs_file_read_iter"]
    C --> F["ovl_read_iter：转发到底层文件"]
    C --> G["procfs：seq_read 等现场生成"]
    D --> H["buffered 路径：filemap_read"]
    E --> H
    H --> I["未命中：a_ops->read_folio 或 readahead"]
    I --> J["ext4：mpage 与 buffer_head"]
    I --> K["XFS：iomap 路径"]
    J --> L["通用块层与设备，回填页缓存"]
    K --> L
    classDef vfs fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef impl fill:#50fa7b,stroke:#69ff47,color:#282a36
    classDef fs fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef blk fill:#ff79c6,stroke:#ff5555,color:#282a36
    class A,B,C vfs
    class D,E,F,G impl
    class H,I fs
    class J,K,L blk
```

从上图不难看出，教科书常说「同一个 `read()` 在 ext4 与 XFS 上走不同代码」，方向对，但分派点被说错了，缓冲 IO 最终都收敛到同一个 `filemap_read`，两者真正的差异发生在第五张表，也就是挂在 inode 的 `i_mapping` 上的 `address_space_operations`，它负责页缺失时怎么把数据读进来，[[Linux/文件系统与存储/04 ext4 深度解析——日志、Extent 树与 Flex BG|ext4]] 仍以 buffer head 与 mpage 路径为主，[[Linux/文件系统与存储/05 XFS 文件系统深度解析——B+ 树与日志架构|XFS]] 已全面转向 iomap。

**VFS 统一的是接口，数据通路的分岔发生在第五张表 `address_space_operations` 上，四张对象表负责对象与操作，`a_ops` 负责内容如何进出页缓存。**

在会话共享这件事上，把 fd 的复制方式与 file 的创建方式分开看，语义就清楚了，`fork()` 与 `dup()` 都会新建一个 fd 表项，但不会新建 file，只是把 `f_count` 加一，两个 fd 因此共享同一个偏移量，而再次 `open()` 会新建一个 file，偏移量各自独立。

| 操作 | 新 fd | 新 file | 偏移与共享语义 |
| --- | --- | --- | --- |
| `fork()` | 子进程一份 | 不新建，`f_count` 加一 | 父子共享 `f_pos` |
| `dup()` | 是 | 不新建 | 两个 fd 共享偏移 |
| 再次 `open()` | 是 | 新建 | 各自独立偏移 |
| `SCM_RIGHTS` 传 fd | 接收方一份 | 不新建 | 跨进程共享会话 |
| `mmap()` | 否 | 不新建，VMA 持有引用 | 生命周期延到 `munmap` |

这张表能解释一批实战问题，多线程共享一个 fd 做 `read()` 时偏移量是共享的，两个线程各读一半、结果交错，这不是线程安全问题而是语义使然，解决办法是用 `pread()`，它把偏移作为参数传入、不修改 `f_pos`，天然无状态。

反过来，追加写之所以要 `O_APPEND`，也是因为「先 `lseek()` 到末尾再 `write()`」在共享 file 上会把定位与写入拆成两步，中间被别的写者插队就会互相覆盖，`O_APPEND` 把两件事合成一步，本地文件系统上由 VFS 在写路径里持锁完成，网络文件系统上要另作判断。

共享 file 上的 `read()` 与 `write()` 每次都要更新 `f_pos`，这个更新由 `f_pos_lock` 保护，所以高并发共享同一个 fd 的读会在锁上排队，这是一处不常被注意到却真实存在的争用点，与 inode 的 `i_rwsem` 是两把不同的锁。

`close()` 的语义也比直觉复杂，它做的事是从 fd 表里摘掉表项并 `fput` 一次，`fput` 把 `f_count` 减一，只有减到 0 时才调用 `f_op->release`、释放 dentry 与 inode 引用，而 `fput` 还可能是延迟执行的，中断上下文或持有锁的路径上不能立刻做释放，内核把它挂到 task_work 上，等系统调用返回用户态前再处理。

于是「`close()` 返回了，文件一定已经关闭」这个假设并不严格成立，只是很快就成立了，另外 `O_CLOEXEC` 决定 `exec` 时 fd 是否自动关闭，不设它会让子进程继承一堆不该继承的描述符，这也是服务重启后端口仍被占的常见原因之一。

理解了打开这一侧的会话状态，我们就可以把整条链最末端的那笔账算完，也就是当一个名字被删除、一次挂载被卸载、一个进程还捏着打开的文件时，内核究竟按什么顺序结算这三本账。

## 删除、卸载与三本账：空间什么时候真正回来

「删除文件」在 VFS 里被拆成两件事，删名字与销毁 inode，`unlink()` 只负责前一半，而且它的前提检查比想象中多，父目录要有写权限与搜索权限，文件不能是不可变属性，在带粘滞位的目录里还要求调用者是文件属主或目录属主。

检查通过后，`vfs_unlink` 持父目录的 `i_rwsem` 调用文件系统的 `i_op->unlink`，具体实现从目录数据里删掉那条名字映射，并把 `i_nlink` 减一，然后 VFS 调用 `d_delete` 处理 dentry，真正决定「空间有没有回来」的，就是 `d_delete` 之后的那一步。

如果这个 dentry 已经没有任何引用，既没有 file、没有子 dentry、也没有路径解析拿着它，`d_delete` 会把它变成负项并 `iput` 掉它持有的 inode，inode 的 `i_count` 随之归零，而 `i_nlink` 已经是 0，两个条件同时满足，`iput_final` 调用 `evict_inode`，清理页缓存、释放数据块、把 inode 标记为空闲，这个过程同步发生，`rm` 返回时空间大多已经回来。

如果这个 dentry 仍被打开的文件持有，`d_delete` 只做 unhash，把它从 dcache 的哈希表里摘掉，让新的路径查找再也找不到它，但 dentry 与 inode 都活着，`i_count` 大于 0，空间要等最后一个持有者放手才回收。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["unlink(path)"] --> B["检查父目录权限、粘滞位与文件属性"]
    B --> C["i_op->unlink：删目录项<br/>i_nlink 减一"]
    C --> D{"dentry 还有引用吗<br/>file、mmap 或子 dentry"}
    D -->|"没有"| E["d_delete 转负项<br/>iput 释放 inode 引用"]
    E --> F["i_count 归零且 i_nlink 为 0"]
    F --> G["evict_inode：截断页缓存<br/>释放数据块与 inode"]
    G --> H["rm 返回，空间已回收"]
    D -->|"有"| I["d_delete 只 unhash<br/>dentry 与 inode 继续存活"]
    I --> J["文件不可见，空间仍占用<br/>lsof 显示 deleted"]
    J --> K["最后一个持有者放手<br/>close、munmap 或进程退出"]
    K --> G
    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef live fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef free fill:#50fa7b,stroke:#69ff47,color:#282a36
    class A,B,C,D,I,J,K step
    class E,F free
    class G,H free
```

如上图所示，`unlink()` 只是把名字从目录树上摘掉，inode 与数据块的寿命由 `i_count` 决定，所以**`unlink()` 删掉的是名字，不是 inode 本身。**

这里还有一个容易被忽略的崩溃语义细节，如果 `unlink()` 执行到一半掉电，磁盘上可能出现「目录项已删、inode 还标记为占用」的孤儿 inode，ext4 的应对是在 `i_nlink` 归零时把这个 inode 挂进磁盘上的孤儿链表，下次挂载时由日志回放与孤儿清理把残留收尾，所以「删了但没关」的文件在掉电重启后不会永远泄漏。

现场遇到「`rm` 之后 `df` 不降」，按引用链去找，绝大多数落在三种情况里，第一种是某个进程仍持有 fd，`struct file` 指向 dentry 再指向 inode，`i_count` 大于 0，判据是 `lsof +L1` 或者 `/proc/*/fd` 里出现 `(deleted)`。

第二种是仍有硬链接，另一条目录项让 `i_nlink` 保持大于 0，判据是 `ls -l` 的链接计数大于 1，或者用 `find /data -inum <inode 号>` 找到剩余的别名，处置办法是把剩余名字也删掉，或者确认它本来就是别名。

第三种是被 `mmap` 映射，VMA 的 `vm_file` 持有 file，判据是 `/proc/<pid>/maps` 里有该文件，`/proc/<pid>/map_files` 可见，处置办法是 `munmap()` 或结束进程，如果映射页是脏的，还要等脏页回写完成才能释放。

```bash
$ lsof +L1 | head -5
COMMAND  PID USER   FD   TYPE DEVICE SIZE/OFF NLINK   NODE NAME
app     2388 app    17w   REG  253,1  8388608     0 524291 /data/old.log (deleted)

$ find /proc/[0-9]*/fd -lname '*deleted*' 2>/dev/null | head -5
/proc/2388/fd/17
```

上面 `lsof +L1` 输出的 `NLINK` 列为 0，说明这条 inode 已经没有目录项指向它，`NAME` 列末尾的 `(deleted)` 是内核在路径反查时加上的标记，而第二段命令是在没有 `lsof` 的机器上直接翻 `/proc` 的等价做法。

`/proc/<pid>/fd` 里的 `(deleted)` 标记来自 `d_path` 的反查逻辑，因为 dentry 已经被 unhash，`d_path` 拼不出原来的路径名，只能把「已经删掉」这个事实标在输出里，而文件内容本身仍然可以通过 `/proc/<pid>/fd/<N>` 读出来，这也是运维现场抢救误删日志的常用通道。

除了这三种，目录还可能被进程钉住，每个进程的 `fs_struct` 存着 root 与 pwd 两份路径，两份都以 `(mount, dentry)` 的形式持有对应目录，判据是 `ls -l /proc/<pid>/cwd` 指向哪里，这种情况通常表现为 `umount` 报忙而不是空间不降，因为目录 inode 本身很小，真正的杀伤力在挂载点与命名空间上。

还有两类更隐蔽的持有者，一类是内核自身，`loop` 设备、`swap` 文件、device mapper 的目标、被打开的块设备都会持有对应文件的引用，于是你既删不掉也看不见，另一类是网络文件系统的 silly rename，NFS 客户端在删除一个正被打开的文件时，会把它改名为 `.nfsXXXX` 再删，等最后一个使用者关闭后才真正删除。

在服务器上看到一个以 `.nfs` 开头的怪文件，基本可以确定有客户端还开着它，这种命名约定就是 NFS 为了在「删除」与「保留已打开文件」之间取得一致而做的妥协，本质上是把 unlink 拆成了 rename 加延迟删除。

`du` 与 `df` 对不上是这类故障的典型信号，但要对上号还得排除其他原因，ext4 默认保留 5% 给 root，`tune2fs -m` 可以调整，稀疏文件按实际块记账，预分配已经记账但尚未写入，日志区固定占用，以及文件系统自身的元数据开销，把这些常规差异排掉之后剩下的缺口，才轮到「已删除未释放」。

```bash
$ df -h /data
Filesystem      Size  Used Avail Use% Mounted on
/dev/nvme0n1p1  916G  812G   58G  94% /data
$ du -sh /data/* 2>/dev/null | sort -h | tail -3
12G     /data/app
44G     /data/logs
$ lsof +L1 | awk '$7 > 0 {print $7, $9}'
```

上面这段对比里，`du` 只统计到 56G，而 `df` 显示已用 812G，中间的巨大缺口既可能来自已删除未释放，也可能来自保留块、稀疏文件与预分配，所以正确的排查顺序不是先怪文件系统，而是先分账、再按引用链定位持有者。

`umount` 失败与空间不释放查的其实是同一件事，都是「谁还捏着引用」，`fuser -m` 查的是工作目录与打开文件，`lsof +D` 查的是目录下的打开文件，`/proc/<pid>/mountinfo` 查的是命名空间差异，而 `umount -l` 只是把文件系统从命名空间里摘掉，引用不归零之前内核对象不会销毁。

更隐蔽的是容器场景，容器删除之后宿主机磁盘空间不回收，常见来源是旧根目录仍被某些进程的 root 或 fd 钉住，或者容器里的进程在 `pivot_root` 之后还拿着旧根的目录句柄，排查要从宿主机上找那些进程，而不是在容器里 `rm`。

与 `unlink()` 相对的另一个高频操作是 `rename()`，同一个文件系统内的改名由 VFS 持两个父目录的 `i_rwsem` 完成，表现为一次原子替换，而跨文件系统的改名会直接返回 `EXDEV`，`mv` 只能退化成复制加删除，改名改变的是目录项而不是 inode 内容，所以已经打开的文件仍然指向旧 dentry 与同一个 inode，至于改名结果何时在掉电后保留下来，则要像文件内容一样依赖目录本身的 `fsync()`，这部分持久性边界我在 Page Cache 那一篇里讲得更细。

最后还要补两个容易混淆的边界，一是 `truncate` 与 `unlink` 的区别，`>` 重定向会截断文件内容但保留 inode 号与所有已打开者的会话，很多「日志轮转后新日志还写到旧文件里」的事故就是这么来的，正确做法是让应用重开文件，或者用 `copytruncate` 并接受那一段竞态。

二是 inode 号不是跨时间的身份，`ls -i` 看到的数字只在一个文件系统内唯一，删除之后还可能被新文件复用，把它当作身份标识会得出「inode 号相同所以是同一个文件」的错误结论，网络文件系统与备份工具早就绕开了这个问题，文件句柄里除了 inode 号还带 `i_generation` 世代号，`name_to_handle_at` 与 `open_by_handle_at` 用它做陈旧检测，`ESTALE` 这个错误码就是「句柄所指的 inode 已经不是你记得的那个」的正式表达。

同样的道理也适用于路径的去重，硬链接是同一个 inode 挂多个 dentry，bind mount 是同一个 dentry 与 inode 被两个 mount 引用，overlayfs 的读写层与底层则是两个 inode 通过内部钩子对应起来，判断「这些路径是不是同一个文件」时，先看是哪种机制造成的重复，再选工具，比直接比 inode 号可靠。

把这些机制收拢起来看，**卸载失败与空间不释放，查的都是同一件事：谁还捏着引用，而引用的背后是三本各自独立的账。** 只有把名字账、对象账与会话账分开核对，你才能在 `rm` 不生效、`df` 不下降、`umount` 报忙这些现象里迅速找到那一根还没放手的引用。

## 总结

在今天这篇文章中，我为你详细讲解了 VFS 的四个内存对象、路径解析、三处缓存与三本引用账之间的关系。

回顾整条主线，我们先从 SunOS 的 vnode 讲起，看到 VFS 如何用超级块、inode、dentry 与 file 四个对象把所有文件系统收编到同一套合同之下，也看清了 `i_op` 与 `f_op` 两张表如何把结构操作与内容操作分开；接着沿着一次 `open("/a/b/c")` 走完了 `path_init`、RCU-walk、`lookup_slow`、`d_revalidate`、`step_into` 与权限检查，明白了路径解析的每一步都是缓存与一致性之间的交换；然后拆开了 dcache 的四种身份、三层锁与按超级块收缩的回收器，以及 inode 缓存、硬链接与三本账；最后落到 `struct file` 的会话状态、操作表分派与 `unlink` 的结算过程。

**文件系统的一致性边界，最终落在「名字、对象、内容」三本账各自归零的时机上，VFS 用引用链把这三本账串成了一条可以逐项核对的因果链。** 理解了这一点，「删了文件空间不回来」「卸载总是报忙」「两个 fd 互相抢偏移」就不再是玄学，而是一次可以按对象、按缓存、按引用计数的清点。

在下一篇文章中，我们会顺着这条链继续往下走，进入 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]]，看看文件内容在内存里究竟以什么形态被缓存、脏页什么时候被写回，以及 `fsync()` 的承诺到底终止在哪一层。

## 参考资料

1. S. R. Kleiman, *Vnodes: An Architecture for Multiple File System Types in Sun UNIX*, USENIX Summer Conference, 1986: https://www.usenix.org/legacy/publications/library/proceedings/summer86/kleiman.pdf
2. Linux Kernel Documentation, *Filesystems: VFS*: https://docs.kernel.org/filesystems/vfs.html
3. Linux Kernel Documentation, *Pathname lookup*: https://docs.kernel.org/filesystems/path-lookup.html
4. Linux Kernel Documentation, *The /proc Filesystem*: https://docs.kernel.org/filesystems/proc.html
5. Linux Kernel Documentation, *sysctl/vm*（`vfs_cache_pressure` 与 `drop_caches`）: https://docs.kernel.org/admin-guide/sysctl/vm.html
6. Linux man-pages, *open(2)*、*openat2(2)*、*path_resolution(7)*、*unlink(2)*、*close(2)*: https://www.kernel.org/doc/man-pages/
7. Neil Brown, *RCU-walk: faster pathname lookup in Linux*, LWN.net, 2015: https://lwn.net/Articles/649115/
8. Linux Kernel 源码，`fs/namei.c`、`fs/dcache.c`、`fs/inode.c`、`fs/open.c`、`include/linux/fs.h`（kernel 6.x）: https://github.com/torvalds/linux
