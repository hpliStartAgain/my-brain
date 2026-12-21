---
title: "10 文件系统的安全边界——权限、ACL 与 Capabilities"
date: 2026-12-21
tags: [Linux, 安全, 文件系统, 内核]
keywords: [DAC, i_mode, setuid, setgid, sticky, POSIX ACL, mask, default ACL, Capabilities, fsuid, inode_permission, generic_permission, CAP_SYS_ADMIN, no_new_privs, Seccomp, SELinux, chattr, 容器逃逸]
aliases: [文件系统的安全边界, Linux 文件权限, POSIX ACL, Linux Capabilities, DAC 权限模型]
---

# 10 文件系统的安全边界——权限、ACL 与 Capabilities

**摘要：**

在前面的文章里，我们沿着 VFS、Page Cache 与 IO 接口选型把一次 read() 与 write() 的旅程走到了磁盘，但那条旅程有一个始终没被正面打开的前提：内核凭什么允许你打开这个文件、又凭什么在某个时刻拒绝一次写入。今天这篇文章，我沿着一次 open() 进入内核的判定顺序，把文件系统的安全边界拆成层层叠加的四块拼图：i_mode 里的九位权限与短路匹配、setuid/setgid/sticky 三个特殊位、POSIX ACL 与 mask，以及从进程凭证出发的 Linux Capabilities。我们会看到每一层补住了上一层哪个缺口、又在哪一步被内核真正读懂，看到 fsuid 与五个能力集合如何让「是不是 root」这个问题不再可靠，也会看到容器默认的十四项能力、no_new_privs 与用户命名空间怎样把这份边界重新画一遍。读完之后，你应当能根据 EACCES、EPERM 与 EROFS 判断问题卡在哪道闸门，知道每一次判定发生在路径解析、DAC、能力兜底还是 LSM 钩子里，并用一组基线命令量出机器与容器的真实暴露面。

## 从一次 EACCES 说起：文件权限到底在拦什么

在上一篇文章中，我为你详细讲解了 [[Linux/文件系统与存储/09 应用级 IO 接口选型——Buffered、Direct、mmap 与 io_uring|应用级 IO 接口选型]]，我们说 Buffered、O_DIRECT 与 mmap 的差别主要在于数据如何穿过页缓存、以及应用要不要自己接管缓存与持久化的责任。

不过那条主线只回答了数据怎么搬，却没有回答另一个更靠前的问题：当一个进程调用 open() 指向某个路径时，内核究竟是先让它走到目标文件，还是先把它挡在门外。

你大概遇到过这样的现场：ls -l 看着权限全开，程序仍然返回 Permission denied；换成 root 执行，有些文件依旧改不动；再切进容器，id 明明显示 uid=0，挂载进来的宿主目录却读不了。

这些现象如果只用「chmod 777」去试，往往会越改越乱，因为它们分别卡在权限判定的不同层上，有的连判定都到不了，有的则卡在能力与挂载选项上。

这一篇我们就沿着 open() 的调用链走一遍，看内核在那条链上究竟问了哪几个问题，以及每个问题由哪一块数据结构来回答。

为了给抽象的四层模型找一个抓手，我把它放到一台虚构的构建机 ops-07 上，这台机器同时要满足四个互相打架的需求。

```
/data/build        三个小组共写，新建文件自动归到 devteam
/data/build/audit  审计员 bob 只读，但不能加入 devteam 组
httpd              绑定 80 端口，但不以 root 全程运行
backup-agent       容器内运行，进程在容器里的 uid 是 0
```

这四个需求分别落在了目录特殊位、ACL、文件能力与容器能力集合上，它们合起来就是一台机器完整的权限画像，也正好对应内核判定链上的四次盘问。

先把结论摆在前面：**Linux 的文件权限不是一条规则，而是四次相互叠加的盘问，每一次只回答自己那一层的问题。**

接下来，我们从最底层的 inode 模式字段开始，一层一层看内核怎样把这些答案串起来，最后再回到容器里那句「我是 root 为什么还是不行」。

权限位存在 inode 的 i_mode 字段里，这个字段是 16 位，高 4 位记文件类型，中间 3 位记特殊位，低 9 位记三组 rwx，所有附加机制都要围着这块小小的空间做文章。

理解这个布局很有用，因为后面所有「加得上去的权限」其实都在同一块空间里挤位置，ACL 之所以必须搬到扩展属性，正是因为 i_mode 已经没有空位了。

```c
/* include/uapi/linux/stat.h，位布局简化 */
位 15-12  S_IFMT   文件类型：普通文件 0100000、目录 0040000、
                   符号链接 0120000、字符设备 0020000、
                   块设备 0060000、管道 0010000、Socket 0140000
位 11-9   特殊位：S_ISUID 04000、S_ISGID 02000、S_ISVTX 01000
位 8-0    九位权限：owner rwx、group rwx、other rwx
```

你在 ls -l 里看到的 s 与 S、t 与 T 只差一件事：权限串上对应的位置有执行位时显示小写，没有执行位时显示大写，而大写就意味着这一位当前并不起作用。

给普通文本文件执行 chmod 4755 只会看到 -rwSr--r--，这个 S 就是「setuid 位挂着，但文件不可执行，所以执行时不会触发身份切换」的提示，而不是权限被正确授予；同理，把 setgid 与 sticky 位设在没有执行位的文件或目录上，看到的也会是大写字母。

模式字段负责的第一层判定有一个很容易被忽略的规则：owner、group、other 三段是短路匹配，命中前一段之后内核就不再往后看，也不会把后面几段拿来做并集。

它的直接推论是，一个属主为 alice、模式为 ----rwxrwx 的文件，alice 自己反而打不开，因为内核看到 fsuid 等于属主，就只用 owner 那三个位做结论。

内核的实现把这个顺序写得很直白，acl_permission_check() 会先比对 inode 属主与 current_fsuid()，如果相等就只做 owner 位的掩码判断并直接返回。

```c
/* fs/namei.c，6.6，节选示意 */
if (vfsuid_eq_kuid(vfsuid, current_fsuid())) {
    mask &= 7;
    mode >>= 6;
    return (mask & ~mode) ? -EACCES : 0;
}
```

也就是说，owner 与 group 的权限从来不做并集，alice 即使同时属于 devteam 组，走 owner 分支拿到多少就是多少，组权限再高也补不上 owner 位的缺口。

**九位权限判定是一次短路匹配，而不是一次权限叠加。** 这条规则解释了大量「我给组加了权限他还是不能写」的困惑，源头是人们把权限位当成了累加器，而内核其实把它当成一张按身份分流的表。

接下来再看目录，目录上的 r、w、x 与文件上的 r、w、x 完全不是同一套语义，这是权限体系里最常被记错、也最容易在排障时把人带偏的一处，因为目录的三位管的是名字与路径，而不是文件内容。

r 允许列出目录项的名字，w 允许在目录里创建、删除与重命名条目，x 允许路径解析时穿过目录、对目录内的名字做 inode 查找，这三件事分别对应 ls、unlink 与路径遍历，缺失时返回的错误码可能一样，症状却完全不同。

只给 r 不给 x 的目录会呈现一种奇特状态：ls 能把名字列出来，cat 却打不开其中任何一个文件，因为路径每走一段都要对中间目录做一次 MAY_EXEC 检查。

反过来只给 x 不给 r，你能打开一个已知完整路径的文件，却列不出目录里有什么，这种「藏目录」的土办法挡不住任何知道路径的人，也挡不住脚本按约定路径直接访问。

删除文件的语义还要再拆一层：unlink() 看的是父目录的 w 与 x，而不是被删文件自身的任何一位权限，这一点是后面理解 sticky 位的前提。

**这也就意味着，只要对父目录有写权限，你就能删掉里面别人创建的文件，文件本身的 444 拦不住这一刀。** 这也是公共可写目录必须处理删除边界的原因。

新建文件的默认权限则由 open() 的 mode 参数与 umask 共同决定，实际权限等于 mode 与 umask 按位取反后的与，协作目录要把 umask 从 022 改成 002 才能让组内可写。

很多团队只设了 setgid 忘记调 umask，结果文件组归属对了却对组只读，协作目录只完成了一半，这件事我们在特殊位那一章还会再看到，它说明权限配置往往是一组互相依赖的开关。

umask 的取值直接决定默认姿态：022 让新文件是 644、新目录是 755，027 把同组之外的访问也挡掉，002 配合 setgid 才构成完整的协作目录方案，077 则适合密钥与审计日志目录，选哪一档取决于这个目录里会有多少人需要读写。

九位权限判定还有一条历史捷径：进程 fsuid 为 0 时内核直接放行读写，老代码里写死的是 uid == 0，能力机制出现之后这些判断被换成了 CAP_DAC_OVERRIDE 与 CAP_DAC_READ_SEARCH。

唯一例外是执行权限：即使持有 CAP_DAC_OVERRIDE，只要文件上没有任何一位 x，execve 依然会失败，这一刀由 generic_permission() 的最后一段检查把住。

文件系统类型也会影响判定，/proc 下大量文件的读写不走常规 inode 权限路径，而是由各自的处理函数决定，/proc/<pid>/mem 还需要 ptrace 权限，所以「root 能读一切」在这些路径上并不成立。

符号链接是另一个容易被忽略的特例，Linux 上符号链接的权限位通常显示为 777 且不参与路径解析时的访问判定，真正决定你能否读到的，是链接目标文件的权限以及通往目标的每一级目录，所以看到 lrwxrwxrwx 不必紧张，也不该试图给它 chmod。

把这三类主体与三次动作放在一起，九位的表达力就到顶了：它无法表达「只给某个人」「只给某个组」「默认给未来文件继承什么」，这些都要靠后面的扩展机制补，而每一种扩展也都会带来新的失效面。

把第一层的判定画成图，你会发现它只有三次分流，却决定了后面所有扩展机制要补在哪里，也决定了排障时该看 mode 还是该看 ACL。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["进程访问一个 inode"] --> Q1{"fsuid 等于 inode 属主?"}
    Q1 -->|是| O["只用 owner 位的 rwx 判定"]
    Q1 -->|否| A{"inode 带 POSIX ACL 且 group 位非空?"}
    A -->|是| ACL["posix_acl_permission():<br/>named user、组类条目、mask、other"]
    A -->|否| G{"进程 gid 或补充组命中 inode 组?"}
    G -->|是| GB["只用 group 位的 rwx 判定"]
    G -->|否| OB["只用 other 位的 rwx 判定"]
    O --> R["允许或 EACCES"]
    ACL --> R
    GB --> R
    OB --> R
```

图 1 九位权限的短路匹配与 ACL 的插入位置，如上图所示，owner 分支在 ACL 之前，group 与 other 在 ACL 之后，这个顺序不是实现细节，而是排障时判断「该看 mode 还是该看 getfacl」的依据。

九位模型能表达的主体只有三类：属主、属组、其他人，它无法回答「只给 bob 一个人开一个口子，又不让他进入 devteam 组」这种需求，也不擅长处理大量小团队的交叉授权，因为组是它唯一的多主体聚合手段，而组的成员关系还是全局生效的。

这个表达缺口由 ACL 补上，而 setuid 要补的是另一个缺口：程序如何在某一小段时间里借用一个身份，却不把整个身份永久交给调用者。

## 特殊位：身份借用、组归属与删除边界

i_mode 中间那三位长在最高三位，它们不是「多出来的权限」，而是对普通权限判定流程的三处旁路插入，分别发生在执行、创建与删除这三条路径上。

先看 setuid，这个位的历史动因可以用 passwd 讲清楚，/etc/shadow 的属主是 root、模式通常是 640，普通用户改密码时必须写这个文件，而写权限显然不能开放给所有人。

把写权限开放给所有人等于把全机口令哈希交给离线爆破，于是 Unix 把「写 shadow」这一件事收进 passwd 这个二进制里，再给它一个位，让它在执行时借到 root 身份，特权存活时间被压到几百毫秒。

execve() 提交新程序时，内核会检查目标文件是否带 S_ISUID，若带且当前进程没有 no_new_privs，就把 euid 换成文件属主，并同步调整 fsuid 与保存的设置。

```c
/* fs/exec.c，6.6，节选示意 */
if (task_no_new_privs(current))
    return;                              /* no_new_privs 下直接忽略 suid */
mode = READ_ONCE(inode->i_mode);
if (!(mode & (S_ISUID | S_ISGID)))
    return;
if (mode & S_ISUID) {
    bprm->per_clear |= PER_CLEAR_ON_SETID;
    bprm->cred->euid = vfsuid_into_kuid(vfsuid);
}
```

这段代码里有三个边界值得记住：ruid 保持不变，所以程序能知道真正调用者是谁；补充组不会重置，setuid root 程序会继承调用者的全部组身份；no_new_privs 会让整个判断提前返回。

需要注意执行文件上的 setgid 位只有在同时带组执行位时才生效，内核判断的是 (mode & (S_ISGID | S_IXGRP)) == (S_ISGID | S_IXGRP)，所以一个没有 x 位的 setgid 文件同样只是挂了个位，看起来有 s 实际却在执行时不改变 egid。

setuid 把特权窗口压缩到程序内部的一小段代码，可一旦这个二进制里存在可利用的漏洞，攻击者就能把这几百毫秒的特权完整接管，这也是安全界对 setuid root 一贯「能少一个是一个」的原因。

2022 年初公开的 pkexec 漏洞 CVE-2021-4034 就是样本，一个存在十几年的常规程序，因为对参数计数的假设出了偏差，一次空参数向量就把环境变量挤进参数区并加载了攻击者的模块。

setuid 把身份借给程序，代价是任何一个实现漏洞都会放大成属主级提权，所以基线扫描要看的不是文件数量，而是来源与一致性。

你也能从内核代码里看到另一个常见误解的答案：给 shell 脚本加 setuid 位不会按脚本文件提权，脚本上的 s 位不会让解释器带着脚本所有者的身份运行。

现代内核对脚本会先找到解释器并把 bprm->file 换成解释器二进制，最终凭证按最后那个可执行文件计算，脚本上的 suid 位不在计算范围里，因此 chmod u+s script.sh 基本没有作用。

想给脚本单项特权，干净的做法只有文件 capability，而文件 capability 加在脚本上同样无效，必须加在解释器上，那等于给所有用这个解释器的程序授权，风险反而更大。

脚本这条路被堵死之后，需要单项特权的程序通常有两种做法：把能力烧进二进制，或者把特权动作拆进一个很小的 setuid 助手并把参数校验写死，后者的攻击面取决于助手的输入处理是否经得起构造。

execve 的完整流程，包括解释器替换与凭证提交，我在 [[Linux/进程与调度/04 进程的灵魂替换——exec 家族与程序加载|exec 家族与程序加载]] 里已经拆过，这里只需要记住凭证是在提交新程序的那一刻定下来的。

运维上真正要看的是基线一致性与来源，而不是 setuid 文件的数量，同批机器某台多出两个来历不明的 setuid 程序，那两个就是排查起点。

```bash
# 扫出全机的 setuid 与 setgid 文件
$ find / -xdev -type f \( -perm -4000 -o -perm -2000 \) \
      -printf '%M %u:%g %p\n' 2>/dev/null
-rwsr-xr-x root:root /usr/bin/passwd
-rwsr-xr-x root:root /usr/bin/su
# 找出不属于任何软件包的项，输出为空才安心
$ for f in $(find / -xdev -type f -perm -4000 2>/dev/null); do
      rpm -qf "$f" >/dev/null 2>&1 || echo "unowned: $f"; done
```

这段输出里真正需要你看的不是清单有多长，而是有没有「不属于任何软件包」的条目，以及同批机器之间有没有莫名其妙的差异，前者指向被手工放置的特权程序，后者指向配置漂移。

一个流传很广的细节是 ping 的形态变化，现代发行版的 ping 要么用 ICMP 数据报套接字、要么只带 cap_net_raw 文件能力，干净的机器上还带着 setuid root 通常意味着系统很旧或者被人手工改过。

setgid 位在可执行文件上与 setuid 对称，把 egid 换成文件属组，但它真正被广泛使用的是目录上的另一副面孔，也就是让目录里新建的对象自动继承目录的组。

设在目录上时，setgid 改变的是在这个目录里新建对象的组归属：新文件的 gid 取目录的 gid，新建的子目录还会继承 setgid 位本身，于是整棵子树都被这个规则覆盖。

setgid 目录配合默认 ACL 时，组归属由 setgid 决定，继承的权限由默认 ACL 派生，两者分工不同，把一个当成另一个的替代品，往往会出现「组对了但权限不对」或者「权限继承对了但组又错了」的现场。

协作目录的配置顺序不能反，chown 会清掉特殊位，所以必须先改属主、再设 setgid、最后给存量文件补 chgrp，这个顺序错了会出现「怎么设了 g+s 却没有 s」的现场。

```bash
$ chown -R alice:devteam /data/build
$ chmod 2775 /data/build
$ find /data/build -type d -exec chmod g+s {} \;
$ touch /data/build/probe && ls -l /data/build/probe
-rw-rw-r-- 1 alice devteam 0 ... /data/build/probe
```

上面输出里的属组是 devteam 而不再是创建者的主组，这正是 setgid 目录想要的效果；不过存量文件仍然挂在旧组上，值得顺手检查一遍。

setgid 只对生效之后新建的对象起作用，目录里已有的文件仍然挂在旧组上，所以大规模调整协作目录时 chgrp -R 这一步跑不掉，补位命令也只对已有的子目录生效。

它的失效面在删除上：setgid 与组写权限一起给出去之后，组内任何人都能删别人创建的文件，因为删除只看父目录的 w，而不会去比较创建者是不是你。

要同时拿下「组内可写」与「不能互删」，需要再叠加 sticky 位，把目录模式设成 3775，或者用 ACL 把删除权限按人拆开，这两种方式在协作目录里都常见。

sticky 位的现代语义只对目录有意义：设了 sticky 的目录，删除或重命名条目时内核会额外检查调用者是不是条目所有者、目录所有者或者持有相应特权。

/tmp 的 1777 是最标准样本，所有人都能写、都能进，但只有自己能删自己创建的东西，它解决的是公共可写目录里最基础的一层秩序。

**sticky 保护的是目录里的名字，而不是文件里的内容。** 别人只要把文件模式设成 666，任何能进入目录的用户都能把内容截断重写，sticky 不会拦这一步。

反过来，一个子目录只给写和执行却没有 sticky，任何人都能在里面 unlink 别人的条目再建同名新文件，这就是不需要任何文件权限的替换攻击，符号链接只是其中一种变体。

挂载选项里的 nosuid 与目录上的 setuid 位是两层防线：文件带 s 位只是标在 inode 上，真正执行时还要看它所在的挂载点是否允许 suid，所以把用户可写目录挂成 nosuid 能从根上废掉这些位，而不必逐个摘 s。

setuid、setgid、sticky 三者各自回答一个与普通权限正交的问题，把它们画成旁路插入的图会更清楚，也能看清它们为什么不能互相替代。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    E["execve()"] --> S1{"文件带 setuid?"}
    S1 -->|"是且无 no_new_privs"| C1["euid 与 fsuid 改为文件属主<br/>ruid 保持不变"]
    S1 -->|否| N1["沿用原凭证"]
    M["在目录中创建对象"] --> S2{"目录带 setgid?"}
    S2 -->|是| C2["新对象 gid 取目录 gid<br/>子目录继承 setgid"]
    S2 -->|否| N2["新对象 gid 取创建者主组"]
    U["unlink() 或 rename()"] --> S3{"父目录带 sticky?"}
    S3 -->|是| C3["检查条目所有者、目录所有者或特权"]
    S3 -->|否| N3["只检查父目录 w 与 x"]
```

图 2 特殊位的三条旁路：执行、创建与删除，如上图所示，三个特殊位分别插在 execve、创建对象与删除条目三条路径上，它们与九位权限是正交关系，不参与 owner/group/other 的短路比较。

需要明确的是，chown 会清掉普通文件的 setuid 与 setgid 位，部署脚本里把 chmod 4755 写在 chown 之前，得到的就是一个已经失去 s 位的普通程序，功能会静默失效而不是报错。

另一个容易混进来的机制是写入时的特权清理，内核的 file_remove_privs() 会在文件内容被改写时去掉 setuid/setgid 与 security.capability，升级包覆盖或编辑器保存都会触发。

## POSIX ACL：点对点授权与 mask 的两副面孔

九位模式说不清「只给 bob 读」，ACL 把这个缺口补上，而且补得很轻：不用改动目录原有的九个位，只往 inode 的扩展属性里加一条条目，再配一个上限条目。

ACL 存在 inode 的扩展属性里，访问 ACL 与默认 ACL 分别是 system.posix_acl_access 与 system.posix_acl_default 两个名字，ext4、XFS 与 btrfs 都走这套接口，网络文件系统则各有实现。

```bash
# 给 bob 读和穿越目录的权限，不给他写
$ setfacl -m u:bob:r-x /data/build/audit
$ getfacl -p /data/build/audit
# file: data/build/audit
# owner: alice
# group: devteam
user::rwx
user:bob:r-x          # named user
group::rwx
mask::rwx
other::---
```

这段输出里多出的就是 user:bob 这条 named user，以及一个独立的 mask 条目，它们把 ACL 的结构摊开了：条目负责点名，mask 负责给所有组类条目设一个共同上限。

条目类型固定为 user、group、mask 与 other 四种，named 条目可以有多条，但同一个用户或同一个组只能出现一次，条目顺序也有要求：user:: 在最前，mask 在组条目之后，other:: 在最后，非法顺序在内核的 posix_acl_valid() 里会被直接拒绝。

带 ACL 的文件在 ls -l 的权限串末尾会多一个加号，例如 drwxrwx---+，看到这个加号就必须用 getfacl 看真实条目，而不能只凭九个位猜测实际权限，因为 ls 只告诉你「这里可能有多条规则」，不会告诉你缺的是哪一条。

还有一个更隐蔽的现象：文件带 ACL 之后，ls -l 中间那三位显示的其实是 mask 而不是 group::，所以会出现「看着组是 rwx、组员却写不进去」的现场，根因往往在 mask 而不是组条目。

判定的顺序仍然遵循命中即停，只是候选从三类变成四类：user:: 属主、所有 named user、group:: 与所有 named group、other::，匹配到哪一类就只在那一类里得出允许或拒绝。

这里的组类匹配需要说得精确：内核会逐条检查匹配的 group:: 与 named group 条目，只要某一条已经包含本次请求的全部权限，就进入 mask 校验，而不是先把多条组条目取并集再判定。

这里还有一个跨命名空间的边界：ACL 里的 uid 与 gid 在挂载与容器之间要经过 idmap 映射，容器里看起来匹配的组在宿主上未必是同一个 kgid，所以容器挂载带 ACL 的目录时要以映射后的身份判断，否则 getfacl 的输出会与内核的实际判定对不上。

mask 是这套结构里最容易出错的构件，它像一个上限，约束的是 named user、named group 与 group:: 的实际有效权限，却不会约束属主条目与兜底条目；比如 mask 是 r-x 时，哪怕 named user 写的是 rwx，实际拿到的也只有 r-x，这正是 getfacl 里 #effective 行要提醒你的原因。

属主条目 user:: 与兜底条目 other:: 不受 mask 约束，其余条目都要与 mask 取交集，这就是为什么 mask 一旦被 chmod 改写，所有 named 条目会跟着变，而属主的口子不跟着变。

getfacl 会把被 mask 削掉的权限用 #effective: 标出来，排查时最该看的就是这一行，它直接告诉你「条目写的是 rwx，程序实际拿到的是 r-x」，也能解释为什么「我已经给足权限了」还是报错。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    P["进程访问带 ACL 的 inode"] --> O{"fsuid 等于属主?"}
    O -->|是| UO["user:: 条目"]
    O -->|否| UN{"命中某条 named user?"}
    UN -->|是| M["与该条目权限求交<br/>再与 mask 求交"]
    UN -->|否| G{"命中 group:: 或某条 named group?"}
    G -->|是| M2["匹配条目的权限与 mask 求交<br/>任一条目满足请求即通过"]
    G -->|否| OT["other:: 条目"]
    UO --> R["允许或拒绝"]
    M --> R
    M2 --> R
    OT --> R
```

图 3 POSIX ACL 的条目匹配与 mask 求交，如上图所示，mask 不参与属主与 other 的判定，它只压在组类条目与 named user 头上，这也解释了为什么「把 mask 抬起来」能一次性放宽所有 named 条目。

chmod 与 ACL 共享同一份数据的两种视图，owner 位对应 user::，group 位对应 mask，other 位对应 other::，所以对带 ACL 的文件执行 chmod 会同步改写这些条目，而不是只改表面上的九个位。

**mask 是 ACL 里唯一一个会被 chmod 顺手改写的上限。** 一个为了临时放开组读而执行的 chmod g+r，会把 mask 一起抬高，所有 named user 的有效权限也随之放宽。

反过来 chmod g-w 会把 mask 收紧，某个本该保留写权限的 named user 被一起削掉，这类事故没有报错，只有 getfacl 能看出来，所以工程纪律是文件只要带加号，任何 chmod 之后都回读一次 getfacl，或者改用 setfacl -m m:: 精确控制 mask。

默认 ACL 与 umask 的关系也常被简化为「两者相乘」，这个说法是错的，目录上存在默认 ACL 时，umask 不再参与新对象权限的计算，真正参与收窄的是 open() 的 mode 参数。

内核的 posix_acl_create() 在发现目录没有默认 ACL 时才会执行 mode 与 umask 按位取反后的与运算，有默认 ACL 时改为克隆默认 ACL，再用 mode 去收窄对应的 ACL 条目，最后把结果写进新 inode 的扩展属性。

```bash
# 访问 ACL 管目录本身，默认 ACL 管以后新建的对象
$ setfacl -m u:bob:r-x /data/build/audit
$ setfacl -d -m u:bob:r-x /data/build/audit
$ touch /data/build/audit/out.log && getfacl -p /data/build/audit/out.log
# user::rw-
# user:bob:r-x          #effective:r--
# group::rwx            #effective:r--
# mask::r--
# other::---
```

上面输出里默认 ACL 被继承下来，但普通文件不需要执行位，bob 的 r-x 被 mask 收成 r--，这正是「默认 ACL 不是直接拷贝一份权限」的直观例子，也是新建文件经常看起来比目录更严的原因。

默认 ACL 只对目录有效，也不会自动递归到已有的子目录，子目录要继承必须单独设置，而且新建文件的 user:: 条目由 mode 决定，并不是从默认 ACL 继承，这一点经常被误写成会整体继承。

默认 ACL 与访问 ACL 是两份独立的扩展属性，setfacl -d 只影响目录上那份默认属性，不会顺带改目录自己的访问 ACL，也不会自动给目录里已有的文件补条目，排查「为什么新文件有 ACL 旧文件没有」时先看这一点。

ACL 的存活完全取决于搬运工具愿不愿意搬扩展属性，这一点与每个工具都必拷的九位模式形成鲜明对照，也是线上目录权限反复漂移的根源。

**ACL 的常见失效不是被删除，而是在一次搬运里没被带上。** cp 不带 -p 会按 umask 重建模式并把 ACL 丢掉，cp -a 会带上扩展属性，rsync 需要 -A，tar 需要 --acls，scp 协议本身不传扩展属性。

容器镜像层也一样，取决于构建时 tar 是否带 --acls，以及运行时的解包工具是否保留扩展属性，很多镜像构建默认只保九位模式，把 ACL 留在了构建机上。

mv 在同一文件系统内只是 rename()，inode 没动所以 ACL 还在；跨文件系统会退化为复制再删除，是否保留就回到 cp 与工具选项上了，看起来都是 mv，结果可能完全不同。

备份与恢复同样如此，只备份数据不带元数据的方案会在恢复时集体丢 ACL 与文件能力，所以「恢复后审计读不了」这类事故往往在备份方案选型那一刻就埋下了，事后补 ACL 只能算止损。

线上 ACL 事故很少是被谁删掉，更多是在某次看不出异常的 scp 或 rsync 里没被带上，第二天审计员读不了，getfacl 一看干干净净，所以搬运工具的参数也是权限配置的一部分。

## Capabilities：把 root 拆成能力位与五个集合

九位与 ACL 都是围着文件转的，setuid 则把身份借给程序，但「root 什么都能做」这件事本身粒度太粗，capabilities 就是对它的拆解，把一项项特权变成可以单独授予和回收的位。

这个思想来自 1990 年代中期的 POSIX 1003.1e 草案，把 root 的全能权力拆成一张可枚举的能力表，内核在特权操作的入口查「你持有这一项吗」，而不是查「你是不是 uid 0」。

Linux 的落地分三步：早期 2.2 只够 init 使用，2008 年的 2.6.24 让文件能力可以烧进二进制，2015 年的 4.3 补上环境能力，才让非 root 进程把能力传给子进程有了正常路径。

到 6.x 内核，能力编号排到 40 号 CAP_CHECKPOINT_RESTORE，总数随版本只增不减，系统当前支持的最大编号可以从 /proc/sys/kernel/cap_last_cap 读出来，做脚本兼容时要以这个值为准。

```bash
$ cat /proc/sys/kernel/cap_last_cap
40
$ capsh --decode=00000000a80425fb
0x00000000a80425fb=cap_chown,cap_dac_override,cap_fowner,cap_fsetid,
cap_kill,cap_setgid,cap_setuid,cap_setpcap,cap_net_bind_service,
cap_net_raw,cap_sys_chroot,cap_mknod,cap_audit_write,cap_setfcap
```

上面那串位图是容器默认能力集合的指纹，恰好 14 位，把编号逐个对上就是后文要讲的那份清单，capsh --decode 可以替你做这件事，但真正有用的读法是拿它去和宿主做差异比对。

从内核 4.14 开始，文件能力还有 v3 版本，它在扩展属性里额外记录命名空间的 rootid，用来支持非初始用户命名空间里的文件能力，普通主机上看到的多数还是 v2，容器里挂载带文件能力的二进制时要留意版本差异。

与文件权限直接相关、也最常出现在默认集合里的能力只有少数几项：CAP_CHOWN 改属主与属组，CAP_DAC_OVERRIDE 绕过读写执行检查，CAP_DAC_READ_SEARCH 绕过读检查与目录搜索，CAP_FOWNER 绕过属主限制改模式。

再往外是 CAP_FSETID 让修改文件时不清 setuid/setgid，CAP_SETUID 与 CAP_SETGID 直接伪造身份，CAP_SETPCAP 修改自身与子进程的能力集，CAP_SYS_CHROOT 调用 chroot()，每一项都能单独撑起一条提权路径。

剩下几项的危险性更高：CAP_SYS_ADMIN 覆盖挂载、改主机名、操作 namespace 与大量 ioctl，CAP_SYS_PTRACE 可以读写任意进程内存，CAP_MKNOD 配合可写挂载能造设备节点直接读盘。

除了文件能力，进程还可以调用 capset() 调整自己的能力集合，或者用 prctl(PR_CAPBSET_DROP) 从 bounding set 里丢掉某一项，后者需要 CAP_SETPCAP，容器运行时启动时正是这样逐项收窄的，所以你在容器里看到的 CapBnd 往往比宿主小一圈。

把这部分能力收走很容易，难的是收走之后应用还能跑，这也是默认能力集合始终停在兼容性折中值上的原因，收得太狠，第一线的工程师就会去找 --privileged 或者 setuid 绕过。

文件能力是 setuid 的现代替代品，它存在 inode 的 security.capability 扩展属性里，执行时按规则提升进程的能力集合，而不是简单把 euid 变成 0，因此可以只给「绑定 80 端口」这一项；给文件设置这个扩展属性需要 CAP_SETFCAP，普通用户不能给自己造特权二进制。

```bash
# 先摘掉 setuid，再烧入单项能力；两件事互不替代
$ chmod u-s /usr/sbin/httpd
$ setcap cap_net_bind_service=ep /usr/sbin/httpd
$ getcap -v /usr/sbin/httpd
/usr/sbin/httpd cap_net_bind_service=ep
```

=ep 里的两个字母是集合名，e 是 effective，表示执行后立即生效；p 是 permitted，表示进程可以持有的上限；第三个字母 i 是 inheritable，用于跨 exec 传递，实践中很少单独使用。

写成 =p 而不带 e 时，进程拿到了能力却没有启用，需要程序自己调用 cap_set_proc() 才能用，这是刻意给不信任的程序少一点默认特权，也是很多服务 setcap 之后仍然报权限错的常见原因。

文件能力与 ACL 一样依赖扩展属性的搬运，cp 默认不搬，tar 需要 --xattrs，scp 不搬；它还有两个 ACL 没有的失效形态，一个是能力与逻辑分离，一个是能力会被写入抹掉。

**文件能力把特权附着在二进制的 inode 上，而不是附着在程序的行为上。** 程序运行时真正执行的逻辑来自配置、插件、脚本与共享库，攻击者不必替换二进制，改它能加载的东西就能借这份能力办事。

第二个失效形态是能力会被写入抹掉：文件内容一旦被修改，file_remove_privs() 会清掉 security.capability，升级包覆盖、cp 覆盖、编辑器保存都会让 getcap 的输出悄悄变短，部署脚本里 setcap 必须排在写文件之后。

文件能力只是拼图的一半，另一半在进程凭证里，内核把「这个进程是谁」集中放在 struct cred 中，文件访问、信号发送与能力检查都读这一份结构，而不是每次去翻 /etc/passwd。

```c
/* include/linux/cred.h，节选简化 */
struct cred {
    kuid_t   uid, euid, suid;        /* real / effective / saved */
    kgid_t   gid, egid, sgid;
    struct group_info *group_info;   /* 补充组 */
    kuid_t   fsuid;                  /* 文件访问实际使用的 uid */
    kgid_t   fsgid;
    kernel_cap_t cap_inheritable, cap_permitted, cap_effective,
                 cap_bset, cap_ambient;
};
```

这几个身份字段的分工可以用门禁比喻串起来：real uid 是工牌上的名字，effective uid 是当下刷开的权限等级，saved uid 是随时可以切回去的那一档，而 fsuid 是进门时真正被读的那张卡；group_info 里的补充组则在目录与文件的组匹配时一起参与判定，所以只改主组有时并不能改变访问结果。

大多数时候 fsuid 等于 euid，setfsuid() 可以把它们分开，专为「临时以另一个身份访问文件而不改变进程整体权限」准备，这也是文件权限判定里始终用 current_fsuid() 的原因。

五个能力集合不是并列的清单，它们之间有明确的包含与演化规则：permitted 是进程有权持有的上限，effective 是当前生效的集合，capable() 查的正是它，写错一个集合就会出现「有能力却不生效」。

inheritable 是跨 exec 可以传给下一个程序的部分，bounding 是天花板，任何 exec 都不能让进程获得集合之外的能力，ambient 则是 4.3 补上的第五集合，让非特权进程也能把能力带过 exec。

execve() 的变换规则在 capabilities(7) 里写得很清楚，新的 permitted 由 inheritable 与文件 inheritable 的交、文件 permitted 与 bounding 的交，以及 ambient 三部分并起来，新的 inheritable 与 bounding 保持不变。

新的 effective 则取决于文件能力的 effective 位：置位时等于新的 permitted，未置位时只保留 ambient，这也是 =ep 与 =p 的实际差别所在，也是不写 e 时「能力在但用不了」的机制解释。

把这条公式落到容器里，你就能解释为什么非 root 进程执行一个带文件能力的二进制时能力会被清掉又被补回，也能解释为什么没有 effective 位时程序必须显式调用 cap_set_proc()，否则 getcap 看着有、运行起来却没有。

当进程的 real 或 effective uid 为 0，或者执行的是 setuid-root 程序时，内核在计算时把文件的 inheritable 与 permitted 视为全 1，于是进程拿到的能力只被 bounding set 限制。

**所以 bounding set 才是真正的边界：setuid 可以把 permitted 撑满，但撑出来的只能是 bounding 里那些位。** 容器运行时对能力的裁剪，最终也都是落在这个集合及其派生集合上。

no_new_privs 会改变这条规则，bprm_fill_uid() 在开头检查 task_no_new_privs(current) 并直接返回，文件上的 setuid 位与文件能力在 exec 时都不再提升特权。

这个标记由 prctl(PR_SET_NO_NEW_PRIVS) 设置，3.5 引入，一次设置不可撤销，后代进程全部继承，它掐断的正是 setuid-root 提权那条最古老的路径，也是容器默认安全配置里性价比最高的一项。

no_new_privs 与 capability 的关系是互补而不是替代：前者阻止通过 exec 获得新特权，后者决定当前进程已经持有什么，两者叠加才能把「既不能提权、也没有多余能力」这件事说完整，只做其中一个都会留下缺口。

它还有第二个身份：加载 seccomp 过滤器要求进程要么持有 CAP_SYS_ADMIN，要么已经处于 no_new_privs 状态，容器运行时通常先设 no_new_privs 再装 seccomp 过滤器，两者因此经常一起出现。

把进程凭证、文件权限与能力变换放在一起看，才能理解「容器里的 root 为什么不是宿主 root」这句话到底在说什么，也才能看懂下一章判定链里能力兜底为什么有条件。

## 判定的调用序：从 link_path_walk 到 LSM 的六道关

把四层机制分开看容易，难的是排障时判断这次拒绝发生在哪一层，答案藏在 open() 的调用顺序里，也藏在每一步返回的错误码里。

open() 进入内核后首先做路径解析，link_path_walk() 会一段一段走完路径，每走一段就对中间目录做一次 MAY_EXEC 检查，最终落到 inode_permission()。

路径解析的检查发生在拿到 inode 之前，所以它用的是目录自身的权限位与目录的 ACL，而不是目标文件的权限；一个目录的 x 位缺失会让整棵子树变得不可达，哪怕子树里每个文件都是 777。

如果中间目录缺 x，这一步就返回 EACCES，根本走不到目标文件，所以「文件本身权限全开却打不开」的第一嫌疑永远是路径上某个目录缺 x，而不是文件模式。

路径解析完拿到目标 inode，才轮到 VFS 通过 i_op->permission 问具体文件系统，绝大多数文件系统没有自己实现，于是落到通用的 generic_permission()，VFS 的对象与方法表在 [[Linux/文件系统与存储/02 VFS 虚拟文件系统——超级块、inode、dentry 与 file|VFS 虚拟文件系统]] 里已经拆过。

```c
/* fs/namei.c，6.6，generic_permission 的主干 */
int generic_permission(struct mnt_idmap *idmap,
                       struct inode *inode, int mask)
{
    int ret = acl_permission_check(idmap, inode, mask);
    if (ret != -EACCES)
        return ret;                       /* DAC 已给出结论 */

    if (S_ISDIR(inode->i_mode)) {         /* 目录：能力可以兜底 */
        if (!(mask & MAY_WRITE) &&
            capable_wrt_inode_uidgid(idmap, inode, CAP_DAC_READ_SEARCH))
            return 0;
        if (capable_wrt_inode_uidgid(idmap, inode, CAP_DAC_OVERRIDE))
            return 0;
    }
    /* 文件：只读可由 READ_SEARCH 兜底；执行需至少一位 x */
    ...
}
```

这段代码说明了能力的兜底位置：DAC 返回 -EACCES 之后，内核才去看调用者是否持有 CAP_DAC_READ_SEARCH 或 CAP_DAC_OVERRIDE，而且对普通文件的执行权限额外要求文件至少有一个 x 位。

创建文件、删除文件与重命名文件的权限检查落在父目录的写与执行位上，而不是目标文件本身，这也是为什么「乱改文件权限」解决不了「删不掉文件」的问题，真正要查的是父目录的 w 与 x 以及 sticky 位。

capable_wrt_inode_uidgid() 这个函数名里的 wrt_inode_uidgid 值得单独提：能力检查要确认 inode 的属主在调用者的用户命名空间里能映射出来，映射不出来的属主不会被这项能力覆盖。

这就是容器里「我是 root 但读不了挂进来的宿主文件」的机制根源，用户命名空间里的 0 与宿主上的 0 不是同一个 kuid，能力只在命名空间内有意义。

DAC 放行之后还有三道闸门，它们与文件内容无关，却各自返回不同的错误码，错误码本身就是定位线索，也是排障时最容易被忽略的一层信息。

第一道是不可变与只追加属性，may_open() 会检查 IS_IMMUTABLE 与 IS_APPEND，chattr +i 或 +a 的文件即使 root 也改不动，返回的是 EPERM 而不是 EACCES，chmod 同样会失败，排查时可以用 lsattr 直接看到文件上的 i 或 a 标记。

不可变属性与只读挂载的区别在于作用范围：chattr +i 作用在单个 inode 上，文件系统挂载为 ro 作用在整个挂载点，前者可以用 CAP_LINUX_IMMUTABLE 摘掉，后者只能重新挂载，两者的排查入口也完全不同。

第二道是只读挂载，写入路径上的 mnt_want_write() 与 sb_rdonly() 会返回 EROFS，现场看到的是 Read-only file system，与权限位毫无关系，chmod 也不会让只读挂载变成可写。

第三道是强制访问控制，LSM 钩子 security_inode_permission() 挂在 DAC 与能力判定之后，SELinux 与 AppArmor 只能让判定更严，不能让判定放宽，拒绝时还会在审计日志里留下 AVC 记录。

把这三道闸门放进同一张决策图，就能解释为什么「chmod 777 仍然不行」的现场往往根本不在 chmod 能碰到的地方，也能解释为什么错误码比现象更有诊断价值。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["open() 或 execve()"] --> B["link_path_walk()<br/>对每个中间目录查 MAY_EXEC"]
    B -->|"目录无 x"| E1["EACCES"]
    B --> C["inode_permission()"]
    C --> D["acl_permission_check()<br/>owner -> ACL -> group/other"]
    D -->|"拒绝"| F{"CAP_DAC_READ_SEARCH 或<br/>CAP_DAC_OVERRIDE 可用?"}
    F -->|是| G["DAC 放行"]
    F -->|否| E2["EACCES"]
    D -->|"通过"| G
    G --> H{"IS_IMMUTABLE 或 IS_APPEND?"}
    H -->|是| E3["EPERM"]
    H -->|否| I{"挂载点只读?"}
    I -->|是| E4["EROFS"]
    I -->|否| J{"LSM 策略允许?"}
    J -->|否| E5["EACCES，常伴 AVC 日志"]
    J -->|是| K["进入具体操作"]
```

图 4 一次文件访问的判定顺序与三个错误码，如上图所示，EACCES 可能来自路径、DAC、能力不足或 LSM，EPERM 来自不可变属性，EROFS 来自只读挂载，先把错误码分开再查对应层，比反复 chmod 有效得多。

**错误码是权限排障里最便宜的分诊信号。** 把常见拒绝点与现场特征收在一张表里，值班时可以先对表再动手，避免在错误的层上浪费十分钟。

| 拒绝点 | 典型错误码 | 现场特征 |
| :--- | :--- | :--- |
| 路径中间目录缺 x | EACCES | ls -l 文件权限正常，cat 报 Permission denied |
| ACL 条目或 UID 映射不匹配 | EACCES | getfacl 有 named 条目，或容器 uid_map 未映射 |
| chattr +i 或 +a | EPERM | root 也改不动，lsattr 可见 i 或 a |
| 挂载点只读 | EROFS | 报 Read-only file system |
| SELinux 或 AppArmor | EACCES | ls -l 全开，AVC 或 audit 日志有拒绝记录 |

这张表不能替你修好权限，但它能把「全开权限再试」换成一次有方向的检查，也能让交接时不必依赖某个人的记忆，遇到同类现场直接按行排查即可。

从排障顺序看，先确认错误码，再按路径、DAC、能力、属性、挂载、LSM 逐层排除，最后才是改配置；如果一上来就 chmod 777，你既没有缩小范围，也可能把问题暂时掩盖成交互式故障，下一次换个人来又要从头猜。

这里的顺序还有一个工程含义：ACL 与能力都在 DAC 阶段参与判定，而 LSM 在它们之后，所以关掉 SELinux 让业务恢复的做法相当于拆掉最后一道闸，正确做法是补标签或补策略。

再补一个容易忽略的边界：创建文件时还要检查父目录的 w 与 x，执行文件时还要额外检查至少有一位 x，这些附加条件不在这条主轴里，却经常是现场真正的拦路虎。

把整条顺序记成一句话：先路径、再 DAC、再能力兜底、再不可变属性、再只读挂载、最后 LSM，每一步返回的错误码不同，排查时就不会把 EACCES 与 EPERM 混在一起猜。

## 容器里的 root：默认能力、no_new_privs 与逃逸面

容器把前面四层机制压缩到同一台机器上，容器内的 uid 0 仍然是 0，但它能做什么由 capability、userns 映射、seccomp 与 LSM 一起决定，而不是由 id 命令的输出决定。

容器运行时不会把 root 的全部能力交给容器，Docker 定义的默认集合是 14 项，Kubernetes 在没有额外声明时沿用运行时给出的默认值，这 14 项就是绝大多数生产容器的起点。

```
CAP_CHOWN             改文件属主与属组
CAP_DAC_OVERRIDE      绕过 rwx 与 ACL 检查
CAP_FOWNER            绕过属主限制改模式
CAP_FSETID            改文件时不清 setuid/setgid
CAP_KILL              向任意进程发信号
CAP_SETGID / SETUID   任意改进程 gid 与 uid
CAP_SETPCAP           改自身与子进程的能力集
CAP_NET_BIND_SERVICE  绑定 1024 以下端口
CAP_NET_RAW           原始套接字
CAP_SYS_CHROOT        调用 chroot()
CAP_MKNOD             创建设备节点
CAP_AUDIT_WRITE       写内核审计日志
CAP_SETFCAP           给文件设置 capability
```

这 14 项的共同点是普通应用跑起来真的会用到，它们构成兼容性与安全之间的折中，这个折中可以从两边看出来：往回收会让老镜像跑不起来，往外放则把攻击面直接送到进程手里。

这份集合是运行时定义的默认值，不是内核强制的安全基线，Kubernetes 的 Pod Security Standards 会按 Restricted、Baseline 与 Privileged 三档给出更细的约束，但最终落到容器里的仍然是运行时与 securityContext 的组合，排查时要以实际进程的 CapEff 与 CapBnd 为准。

往回收，摘掉 CAP_DAC_OVERRIDE，所有「镜像里目录属主不对、应用以 root 硬改」的写法会立刻报权限错；摘掉 CAP_CHOWN，chown 打不动的镜像会一片片挂掉，这就是兼容性的压力。

往外放，CAP_NET_RAW 让容器能发原始包，CAP_SETFCAP 让它能给自己造特权二进制，CAP_MKNOD 让它能建设备节点，这三项在很多场景里根本用不上却属于默认值，这就是安全性的代价。

CAP_SYS_ADMIN 被叫作新 root，原因是覆盖面：挂载与卸载、改主机名、操作 namespace、相当一部分 sysctl、配额管理与大量设备 ioctl 都在它的范围里，单它一项就足以把其余能力拼回来大半。

除了 CAP_SYS_ADMIN，默认集合里的 CAP_DAC_OVERRIDE 也常被低估：它让容器内进程越过全部 rwx 与 ACL 判定去读挂载进来的宿主目录，此时还能拦住它的只剩挂载选项与 LSM，所以「容器里是 root 无所谓」这种说法只在没有挂载宿主目录时成立。

持有它的容器，能力机制几乎不再提供保护，能挂载就能把宿主目录挂进来，能操作 namespace 就能尝试各种 namespace 逃逸技巧，所以除测试与特殊运行时外很难找到正当理由。

所以 --privileged 的含义需要说准：它不只是把 bounding set 填满，还同时关掉默认 seccomp、去掉 AppArmor 或 SELinux 的约束、放开设备访问，并解除对宿主网络与文件系统的限制。

一个 --privileged 容器在安全意义上不是「权限更大的容器」，而是「用 namespace 隔了一下视图的宿主 root」，把它用于让某个监控 agent 跑起来，等于用整台机器的安全性换一次部署便利。

备份代理这类需要读全机文件的容器，正确的写法是先把默认集合整体清空，再逐项补回真正需要的能力，并同时打上 no-new-privileges 与只读根文件系统。

```bash
$ docker run --cap-drop=ALL --cap-add=DAC_READ_SEARCH \
      --security-opt=no-new-privileges \
      --read-only --tmpfs /run backup-agent:latest
```

这条命令的顺序很关键，先 drop 再 add 才不会被默认值渗回来；Kubernetes 里对应的是 securityContext 的 capabilities.drop 清空、capabilities.add 补项与 allowPrivilegeEscalation: false。

**no_new_privs 掐断的是通过 exec 获得新特权的路径，而不是禁止以 root 启动。** 它只禁止继承 setuid 与文件能力带来的提升，容器仍然可以一开始就以 root 启动，想同时禁止以 root 启动要配合 runAsNonRoot。

读 /proc/self/status 是查容器真实权限最快的一步，CapInh、CapPrm、CapEff、CapBnd、CapAmb 五个字段对应五个能力集合，后面跟一张 64 位十六进制位图，第 i 位为 1 就表示持有编号为 i 的能力。

```bash
$ grep -E 'Cap|NoNewPrivs|Seccomp' /proc/self/status
CapInh: 0000000000000000
CapPrm: 00000000a80425fb
CapEff: 00000000a80425fb
CapBnd: 00000000a80425fb
CapAmb: 0000000000000000
NoNewPrivs: 0
Seccomp: 2
```

位图读法真正的用处不在核对默认值，而在比对差异：把容器里的 CapBnd 与宿主 /proc/1/status 的 CapBnd 一比，多出来的几位就是这次部署放宽的特权，比读一堆 YAML 更直接。

NoNewPrivs 为 0 意味着 setuid 在这个容器里仍然有效，Seccomp: 2 表示过滤器处于过滤模式，uid_map 与 user namespace 的 inode 号决定这个 0 在宿主上对应谁。

如果容器启用了用户命名空间，/proc/self/uid_map 通常会出现一行 `0 100000 65536`，意思是命名空间里的 0 映射到宿主的 100000，逃逸出去也只是宿主机上的一个普通用户，这正是 rootless 容器的安全来源，也是默认容器里没有这道门时最容易被忽略的差别。

容器内的 root 与宿主的 root 之间隔着四道门，把它们画在一起，就能看懂为什么 id 显示 uid=0 并不等于拿到了宿主机，也能看懂 --privileged 到底拆掉了哪几道门。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    C["容器内进程<br/>uid 0"] --> G1["门一：UID 映射<br/>userns 内 0 映射为宿主高位 uid"]
    G1 --> G2["门二：bounding set<br/>只能收窄，撑不出集合之外"]
    G2 --> G3["门三：seccomp 与 LSM<br/>DAC 通过后仍可否决"]
    G3 --> G4["门四：挂载与 cgroup<br/>只在允许的挂载点与配额内活动"]
    G4 --> H["宿主 root 的权限范围"]
```

图 5 容器内 root 与宿主 root 之间的四道门，如上图所示，门一只在启用用户命名空间时存在，没开 userns 的容器里容器内 0 就是宿主 0，这道门并不存在；门二永远存在，--cap-drop 与 --cap-add 的效果都落在这里。

门三在默认配置下也在，seccomp 挡掉几十个高危系统调用，AppArmor 或 SELinux 再收一层；门四是资源侧的事实，容器只在被允许的挂载点与 cgroup 配额里活动，四道门是串联而不是并列。

--privileged 的破坏力就在于它同时拆掉门一以外的三道：bounding 填满、seccomp 与 LSM 放开、设备与挂载全部打开，此时只剩 namespace 提供的视图隔离，而 namespace 从来不是安全边界。

容器之外还有两道与 DAC 正交的防线，常被排障现场忽略：挂载选项与文件属性，它们不写在 inode 的九个位里，也不受能力集合的直接控制。

挂载选项按挂载点生效，ro 拦下一切写操作返回 EROFS，nosuid 让这棵树上的 setuid 位失效，noexec 让这棵树上的二进制无法执行，nodev 让设备节点不被解释为设备。

挂载选项与文件属性不参与能力判定，也不会因为容器里是 root 就自动放开，所以排障时看到 EROFS 或 EPERM 先查挂载与属性，往往比查能力集合更快，因为这两层的检查发生在 DAC 之外。

/tmp 的惯例配置是 nodev,nosuid,noexec 三件套，但这些选项不按目录树继承，某个子目录被单独挂载成可执行，整棵树的配置就白做了，历史上不少逃逸就是利用这种重叠挂载。

chattr +i 是唯一写在 inode 自身、连 CAP_DAC_OVERRIDE 都绕不过去的机制，设置与摘除都需要 CAP_LINUX_IMMUTABLE，而默认容器集合里没有它，所以容器里几乎用不上。

它挡掉的不只是攻击者，还有所有顺手改一下的自愈脚本、配置管理工具与日志轮转，所以它必须与配置管理清单同步，否则半年后升级会莫名卡住，值班的人还会以为是磁盘坏了。

SELinux 这类强制访问控制则把决定权从文件所有者手里拿走，由管理员写的策略决定哪个域可以对哪个类型做哪些操作，文件所有者与 root 都不能自行放宽。

```bash
$ getenforce
Enforcing
$ ls -Z /var/www/html/index.html
system_u:object_r:httpd_sys_content_t:s0 /var/www/html/index.html
$ ausearch -m AVC -ts today | tail -5
```

这里有一条对排障极其重要的顺序关系：**SELinux 只能让判定更严，永远不能让判定放宽。** chmod 777 之后仍打不开且日志有 AVC 记录，就是撞在这道门上。

现场常见的误判是「关掉 SELinux 就正常了」，以 setenforce 0 收尾等于把这一层彻底拿掉，正确做法是补标签，执行 restorecon 或用 semanage fcontext 定义规则。

把容器的安全边界与 [[云原生/容器运行时与镜像原理/06 容器安全边界与沙箱容器——Capabilities、Seccomp 与 Kata、gVisor 架构对比|容器安全边界]] 里讲的逃逸路径放在一起看，你会发现所有技巧都在拆这几道门中的一道，Namespace 的机制则可以在 [[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|容器的本质]] 里回看。

安全边界这件事没有「配好了」的状态，只有「当前是什么状态」，四层各自的现状可以分别用一条命令取到，合起来就是一台机器的权限画像。

```bash
# 特殊位、文件能力、关键目录的 ACL、挂载选项
$ find / -xdev -type f \( -perm -4000 -o -perm -2000 \) \
      -printf '%M %u:%g %p\n' 2>/dev/null
$ getcap -r / 2>/dev/null
$ getfacl -R -s -p /data 2>/dev/null | head -30
$ findmnt -no OPTIONS /tmp /data
```

这四条命令的结论要落到数量级与一致性上判断，而不是落到某个绝对阈值上，以最小化安装的 RHEL/CentOS 系主机为例，setuid 文件通常落在十到二十个之间，Debian 系常在个位数。

数量本身没有绝对标准，要盯的是同批次机器之间的一致性，以及 getcap -r / 输出里那些不属于任何软件包或无法解释的能力项，前者发现漂移，后者发现后门。

挂载选项与不可变标志的检查同样如此，/tmp 一类的可写目录应当带 nosuid 与 nodev，必要时带 noexec，lsattr -R 列出的 +i 与 +a 要对得上配置管理清单。

容器侧则看三样东西：/proc/self/status 的 CapEff 与 CapBnd、/proc/self/uid_map 与 gid_map 的映射、/proc/self/ns/user 的 inode 号，三者合起来才是完整的「我是谁」，少了任何一项都可能把容器内的 root 误认成宿主 root。

设备节点是另一个需要单独交代的边界：文件上看到 crw-rw---- 只说明 DAC 允许你打开这个设备节点，真正能否访问还取决于设备 cgroup 的白名单与 LSM，所以容器里即使有 CAP_MKNOD 造出了 /dev/sda，没有对应的设备许可仍然打不开它。

加固顺序通常按改动最小、收益最确定来排：先做 no_new_privs 与 nosuid，再做能力收敛与文件能力清单，然后处理 setuid 基线与 ACL 细化，最后才是 SELinux 策略调整。

基线不是一次性的检查表，而是随每次发布与镜像升级都要重跑的快照：新装一个包可能带来新的 setuid 文件，镜像里多一层 tar 可能带来新的文件能力，受控环境的价值就体现在这些差异能被及时看见。

四层机制没有一层可以省掉，但每一层都只值得收到刚好够用的位置，收得过头会把第一线的解决办法逼回 chmod 777 或者 --privileged，等于把前面所有收紧一次性还回去。

现场最常见的五个误判可以收拢成一组对照：chmod 777 能解决一切权限问题，其实它经常连判定都到不了；root 能读写所有文件，其实会被 /proc、NFS root_squash、只读挂载、chattr +i 与 LSM 拦住。

chown 之后权限会自动正确，其实 chown 会清掉 setuid/setgid 且不重算九位与 ACL；sudo 等于 root，其实 sudo 的 env_reset 与 secure_path 会改变命令看到的 PATH 与配置。

容器里 id 是 root 就是真 root，其实判断要看 CapEff、CapBnd、uid_map 与 userns，而不是看 id 的输出，这五条误判的共同点都是把某一层的现象当成了整条链的结论。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 文件系统安全边界的四层结构：i_mode 的九位与短路匹配、setuid/setgid/sticky 三个特殊位、POSIX ACL 与 mask 的耦合，以及从进程凭证出发的 Capabilities 与能力集合。

回顾主线，我们从一次 open() 的 EACCES 出发，看到 owner/group/other 的短路如何造成反直觉的拒绝，看到特殊位怎样把身份借用、组归属与删除边界插进判定流程，看到 ACL 的 mask 如何被 chmod 改写在扩展属性与九位之间来回咬合，也看到文件能力与 bounding set 如何把 root 拆成一组可收窄的位。

随后我们沿着 generic_permission() 与 acl_permission_check() 把判定顺序串起来，把 EACCES、EPERM 与 EROFS 分别对应回路径、DAC、能力、不可变属性、只读挂载与 LSM，再把视角切到容器，看默认 14 项能力、no_new_privs 与用户命名空间怎样把这份边界重画一遍。

四层机制的共同点是每一层都只在自己那一层内给出结论，跨层的叠加既提供了纵深，也制造了误判的空间；把 open() 的调用顺序、错误码与基线命令放在一起，你就能在权限问题面前先定位、再修复，而不是靠反复 chmod 去试探。

**文件系统的安全边界本质上不是一道墙，而是若干道依次否决的闸门，每一道只对自己那一层负责。** 理解这一点，你就不必再靠 chmod 777 去试探，而是先看错误码、再看 getfacl、再看能力与挂载选项，最后才动属性。

在下一篇文章中，我们会把视角从文件权限移到网络，走进 [[Linux/网络协议栈与套接字/01 网络 IO 的本质——从 socket() 到网卡 DMA|网络 IO 的本质]]，看一次 socket() 如何穿过协议栈抵达网卡。

## 参考资料

1. Linux man-pages, `capabilities(7)`: https://man7.org/linux/man-pages/man7/capabilities.7.html
2. Linux man-pages, `acl(5)`: https://man7.org/linux/man-pages/man5/acl.5.html
3. Linux man-pages, `execve(2)`、`open(2)`、`chmod(2)`: https://man7.org/linux/man-pages/
4. Linux man-pages, `user_namespaces(7)` 与 `proc(5)`: https://man7.org/linux/man-pages/man7/user_namespaces.7.html
5. Linux Kernel 源码, `fs/namei.c`、`fs/posix_acl.c`、`fs/exec.c`、`include/linux/cred.h`: https://github.com/torvalds/linux
6. Docker Docs, *Security*: https://docs.docker.com/engine/security/
7. Kubernetes Docs, *Pod Security Standards*: https://kubernetes.io/docs/concepts/security/pod-security-standards/
8. SELinux Project Wiki, *Type Enforcement*: https://selinuxproject.org/
9. NVD, *CVE-2021-4034*（pkexec 本地提权）: https://nvd.nist.gov/vuln/detail/CVE-2021-4034
