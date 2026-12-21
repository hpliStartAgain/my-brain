---
title: "04 进程的灵魂替换——exec 家族与程序加载"
date: 2026-12-21
tags: [Linux, 内核, 安全, 容器]
keywords: [exec, execve, execveat, ELF, linux_binprm, binfmt, 程序头表, 节头表, PT_LOAD, PT_INTERP, PT_GNU_RELRO, 动态链接器, 重定位, auxv, shebang, setuid, AT_SECURE, ASLR, 静态链接]
aliases: [exec 家族与程序加载, execve 内核实现, ELF 装载与动态链接, 程序加载原理]
---

# 04 进程的灵魂替换——exec 家族与程序加载

**摘要：**

在上一篇文章中，我们沿着 `fork()` 的内核路径把子进程复制了出来，但那个子进程跑的还是父进程的代码，真正让它变成另一个程序的，是 `execve()` 这一次看似暴力的替换。本文沿着一条 `./app` 的装载路线，先拆开 `exec` 家族六个函数与唯一系统调用 `execve` 的关系，再进入内核看清 `linux_binprm`、`linux_binfmt` 与 `search_binary_handler()` 构成的格式处理器框架，随后回到磁盘上的 ELF 文件，把程序头表与节头表、段与节、`PT_LOAD`、`PT_INTERP`、`PT_GNU_RELRO` 与 `PT_GNU_STACK` 逐一对应到 `vm_area_struct` 和内核的映射动作上。接下来我会把动态链接器作为内核交出的第一棒，讲清 `auxv`、初始栈、`ld.so` 自举、重定位与延迟绑定，并解释静态链接为何在云原生时代重新流行；最后落到 `#!` 脚本解析、setuid 位的限制、`ETXTBSY`、`ARG_MAX` 与 `execveat` 这些失败边界和排查手段。文章还会交代这些机制在版本与架构上的差异，包括 `begin_new_exec()` 相对老内核 `flush_old_exec()` 的变化、完全 RELRO 与 `-z now` 的取舍，以及 `noexec` 与 setuid 脚本在容器安全里的真实边界。读完之后，你应当能回答两个问题：一次 `execve()` 究竟换掉了什么、留下了什么，以及当程序装载失败时，错误到底发生在内核、链接器还是 shell 的哪一层。

## 从 fork 之后的空壳说起：exec 到底替换了什么

在上一篇文章中，我为你详细讲解了 [[Linux/进程与调度/03 进程的诞生——fork 的内核之旅|fork 的内核之旅]]，知道了 `fork()` 如何复制页表、打开的文件与信号结构，也知道了写时复制怎样把一次昂贵的地址空间拷贝推迟到真正写入的那一刻。

不过，`fork()` 交给子进程的只是一份父进程的副本，子进程接下来执行的仍然是父进程的代码，如果 shell 想运行 `/bin/ls`，它必须再做一次系统调用，把这份副本换成磁盘上的另一个程序。

这次系统调用就是 `execve()`，你每天在终端里执行的每一条外部命令、容器启动时执行的每一个入口程序、服务进程通过 `exec` 拉起的外部工具，最终都要经过它。

从进程的角度看，`execve()` 做的是一次近乎彻底的「夺舍」：进程号没有变、进程组和会话没有变、打开的文件大多还在，但地址空间、线程、信号处理函数和内存映射被整体换掉，返回用户态时执行的已经是另一个程序的第一条指令。

这也是为什么 `fork()` 与 `execve()` 要分成两步：`fork()` 负责复制出一个可以独立跑的执行流，`execve()` 负责把这个执行流交给新的映像，两者中间留出的那段窗口，正好让父进程与子进程去布置标准输入输出、切换用户或者设置资源限制。

你在 shell 里敲下 `ls` 时看到的三步，就是这对组合最日常的用法：shell 先 `fork()` 出一个子进程，子进程用 `dup2()` 把终端接到标准输入输出后调用 `execve("/bin/ls", ...)`，父进程则调用 `wait4()` 等它结束，而这条善后链条我会在下一篇里继续展开。

回到接口层面，C 标准库给出的 `exec` 家族一共有六个函数，它们的区别可以压缩成两个维度：参数是用可变参数列表还是指针数组，以及要不要用 `PATH` 查找可执行文件、要不要显式传入环境变量。

名字里的后缀就是这两个维度的缩写：`l` 代表 list，参数在调用处逐个列出；`v` 代表 vector，参数放在以 `NULL` 结尾的数组里；`p` 代表 path，会按 `PATH` 逐目录查找；`e` 代表 environment，环境变量由调用者显式传入而不是继承 `environ`。

所以 `execl` 与 `execv` 走同一条路径，只是参数打包方式不同；`execlp` 与 `execvp` 会在用户态先做一次 `PATH` 查找；`execle` 与 `execvpe` 允许传入一份全新的环境，而 `execvpe` 的 `p` 在 glibc 里查的仍然是调用者自己的 `PATH`，不是 `envp` 里的那一份。

**六个函数只是 libc 的六种包装，内核里只有一条 `execve` 路径。**

这句话有一个直接推论：`execvp` 找不到程序时，失败可能发生在用户态的路径查找阶段，也可能发生在内核的装载阶段，两者都可能返回 `ENOENT`，但排查方向完全不同。

你可以用一个最小程序观察这件事：把 `PATH` 设成一个只有空目录的值，再执行 `execvp("ls", argv)`，如果 `ls` 不在当前目录，失败发生在 libc 的逐目录拼接与 `access()` 检查里，内核根本没有收到系统调用。

这也是为什么特权程序里调用 `execvp()` 是一个高风险动作：如果攻击者能改写 `PATH`，或者把同名的可执行文件放进一个排在 `/bin` 前面的目录，特权程序就会以提升后的权限执行攻击者的程序，正确的做法是在 `exec` 之前用 `clearenv()` 清空环境并把路径硬编码为绝对路径。

`execve()` 的另一个特殊性质是成功不返回，整个地址空间被替换之后，调用点所在的代码页已经不在内存里，返回值既没有接收者也没有意义。

```c
execve("/usr/bin/env", argv, envp);
perror("execve");
_exit(127);
```

上面这三行是每个 `execve()` 调用后面都应该有的失败处理：`perror` 只有在内核拒绝装载时才会执行，而 `_exit(127)` 用 127 这个约定俗成的错误码结束进程。

**`execve()` 成功时不返回，因此它后面的每一行代码都只属于失败路径。**

这里必须用 `_exit()` 而不是 `exit()`，因为 `exit()` 会先冲刷 stdio 缓冲区并执行 `atexit` 回调，而这些缓冲区和回调属于旧程序，如果这个进程刚 `fork()` 出来还没 `exec`，父进程残留的缓冲区内容就会被再写一遍。

只处理成功、不处理失败是 `exec` 代码里最常见的漏洞来源：如果 `execve()` 失败，进程会继续执行后面的语句，却仍然带着调用前布置好的文件描述符、环境变量甚至提升后的权限，在 setuid 程序里这几乎等于把 shell 直接送给调用者。

现在你可能会问：既然内核只认 `execve`，那 `system()` 与 `popen()` 这类库函数又在做什么呢？`system()` 会先 `fork()` 一个子进程，让子进程 `execl("/bin/sh", "sh", "-c", command, NULL)`，父进程再 `waitpid()` 回收并按 `wait` 的状态编码解释返回值。

`popen()` 在此基础上多开了一根管道，`"r"` 或 `"w"` 决定数据方向，但它返回的 `FILE *` 必须用 `pclose()` 关闭，因为只有 `pclose()` 会去等子进程结束并返回退出状态，用 `fclose()` 关掉只会留下一个没人回收的子进程。

如果你在实现自己的命令启动器，`posix_spawn()` 往往是比 `fork()` 加 `execve()` 更合适的选择：glibc 在条件允许时用 `clone(CLONE_VM | CLONE_VFORK)` 让子进程共享父进程地址空间直到 `exec`，从而避免复制页表；代价是子进程在 `exec` 之前只能做非常有限的系统调用，文件描述符动作与属性通过 `posix_spawn_file_actions_t` 与 `posix_spawnattr_t` 声明，错误通过返回值直接报告而不是靠子进程写管道。

`execve()` 不解释 `argv[0]` 的含义，进程名可以任意约定，这也是 shell 里 `exec -a name` 能改掉 `argv[0]` 的原因；`envp` 传 `NULL` 在 Linux 上等价于空环境，标准只把它留给实现定义，可移植的代码应显式传一个以 `NULL` 结尾的数组或 `environ`。

这两种接口都把命令字符串交给 shell 解释，所以参数里的空格、分号、反引号与重定向符号都会生效，如果命令里拼进了外部输入，命令注入的风险就落在调用者身上；只需要执行固定程序而不需要 shell 语义时，直接调用 `execve()` 或者 `posix_spawn()` 既安全又少一层进程。

除了 `execve()`，Linux 还提供了两个变体：`execveat()` 在 3.19 引入，多了一个 `dirfd` 与 `flags` 参数，可以在指定目录下解析相对路径，也可以配合 `AT_EMPTY_PATH` 直接执行一个已经打开的 fd；glibc 的 `fexecve()` 就是它的封装。

按 fd 执行解决了两类实际问题：一是程序可以先 `open()` 并校验文件内容，再执行同一个 fd，避免「校验的文件」与「执行的文件」被替换成两个不同对象；二是配合 `memfd_create()`，程序可以把可执行映像写进内存文件再直接执行，磁盘上不留下可被替换的路径。

按 fd 执行也有代价：路径上的目录搜索权限不再参与检查，基于路径的访问控制策略（例如按可执行文件路径匹配的 LSM 规则）必须同时覆盖 `execveat()` 这条入口，否则同一份策略会在这里出现缺口。

还有一个容易忽略的边界与脚本有关：如果通过一个设置了 `O_CLOEXEC` 的 fd 执行脚本，内核为该 fd 构造的 `/dev/fd/N` 路径在 `exec` 之后会失效，`load_script()` 会识别出 `BINPRM_FLAGS_PATH_INACCESSIBLE` 并返回 `ENOENT`，而不会让解释器拿到一个打不开的脚本路径。

把接口层面的关系画成一张图，`fork()`、`exec` 家族、内核系统调用与格式处理器之间的位置就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["fork 之后的子进程"] --> B["exec 家族：execl、execvp、execve 等"]
    B --> C["系统调用 execve 或 execveat"]
    C --> D["linux_binprm 与 search_binary_handler"]
    D -->|"elf_format"| E["ELF 装载器"]
    D -->|"script_format"| F["shebang 解释器"]
    D -->|"binfmt_misc"| G["自定义格式处理器"]
    E --> H["新地址空间、初始栈与入口"]
    F --> H
    G --> H
    H --> I["返回用户态，执行新程序"]
```

如上图所示，六个库函数最终都汇入 `execve()`，内核里的 `search_binary_handler()` 再按文件头部的魔数把装载工作分发给 ELF、脚本或 `binfmt_misc` 处理器，而用户态看到的「执行一个文件」其实是内核与格式处理器协作的结果。

需要明确的是，`execve()` 并不创建新进程，也不改变进程的 PID、TGID、进程组、会话与命名空间，它改变的只是这个进程正在承载的程序映像，这条边界我会在最后一节逐项列出。

这正是 `execve()` 设计中最反直觉的地方：在 Unix 的进程模型里，「进程」是身份与资源的容器，「程序」只是这个容器里当前装载的内容，`fork()` 复制容器，`execve()` 更换内容。

理解了这层分工，你就可以把 [[Linux/进程与调度/01 进程的本质——从程序到进程，操作系统在背后做了什么|进程的本质]] 里讲过的「程序是静态说明书、进程是动态实例」这句话落到系统调用上：`execve()` 就是把另一份说明书装进同一个实例的动作。

接下来我们就进入内核，看一看这份说明书从打开文件到返回用户态，中间要经过哪些结构、哪些回调与哪些提交点。

## execve 的内核路径：linux_binprm 与格式处理器

系统调用入口在 `fs/exec.c` 里落到 `do_execveat_common()`，它做的第一件事是把用户态的路径字符串拷进内核，然后调用 `do_open_execat()` 打开可执行文件。

打开阶段要过几道检查：路径必须能解析到普通文件，调用者必须有执行权限，文件所在的挂载点不能带 `noexec`，文件还不能正被别的进程以写方式打开，最后这一条对应的错误码是 `ETXTBSY`。

打开成功后，内核分配出一个 `struct linux_binprm`，这个结构是整个装载过程的工作台：它保存文件开头的一段字节、解析后的可执行文件与解释器、参数与环境变量的副本、当前栈顶指针以及凭证与提交状态。

接下来 `prepare_binprm()` 会从文件里读入 `BINPRM_BUF_SIZE` 个字节到 `buf` 中，这个常量在绝大多数架构上是 256，长度刚好够放下 ELF 头、解释器路径与一行 `#!` 的开头。

`bprm` 的生命周期里还有两个容易混淆的角色：`file` 是最初打开的可执行文件，`interpreter` 是 `#!` 脚本解析出的解释器文件，`executable` 是最终要交给用户态的映像，较新的内核把这几个指针分开保存，正是为了支持多级解释器链。

```c
struct linux_binprm {
    char buf[BINPRM_BUF_SIZE];   /* 文件开头 256 字节，格式识别用 */
    struct file *file;           /* 最初打开的可执行文件 */
    struct file *interpreter;    /* 脚本或 binfmt_misc 指定的解释器 */
    const char *filename;        /* 进入 /proc/pid/comm 的名字 */
    const char *interp;          /* 实际被装载的程序名 */
    int argc, envc;              /* 参数与环境变量个数 */
    unsigned long p;             /* 新栈的当前顶指针 */
    struct cred *cred;           /* 装载成功后要提交的凭证 */
    unsigned int point_of_no_return:1;
    int execfd;                  /* execveat 传入的 fd */
};
```

上面这段省略了锁、引用计数与各架构相关字段，但把主线保留了下来：`buf` 决定由哪个格式处理器接管，`argc`/`envc` 与 `p` 描述新程序栈上的内容，`cred` 与 `point_of_no_return` 则记录了这次装载有没有跨过不可回头的分界线。

参数与环境变量的复制发生在格式识别之前，内核用 `bprm_stack_limits()` 先算出新栈能给字符串留出多少空间，再把用户态的 `argv`、`envp` 指针数组逐个读出并复制到内核临时页里。

这里就能看到 `ARG_MAX` 与 `MAX_ARG_STRLEN` 这两层限制的来源：总长度受 `MAX_ARG_STRLEN` 之外的 `ARG_MAX` 约束，单个字符串则不能超过 32 个页，4KB 页下就是 128KB，超过任何一个都会在复制阶段得到 `E2BIG`。

**参数与环境变量的总长度在复制阶段就被核账，超限的请求根本到不了格式处理器。**

把 `bprm->p` 暴露成结构体字段而不是局部变量，是因为布置新栈的工作会被脚本解释器的递归装载打断：内核先为脚本构造一份 `argv`，再把它交给解释器处理器，此时栈顶位置必须跨函数调用保持。

准备工作完成后，`bprm_execve()` 会建立新凭证、做安全性检查（例如 `no_new_privs` 与 LSM 钩子），然后调用 `exec_binprm()` 进入格式识别，真正的分发由 `search_binary_handler()` 完成。

分发逻辑很朴素：内核维护一个全局的 `formats` 链表，每个已注册的格式都有一个 `load_binary` 回调，`search_binary_handler()` 逐个尝试，谁返回 0 就由谁接管，谁返回 `-ENOEXEC` 就继续试下一个。

```c
struct linux_binfmt {
    struct list_head lh;
    struct module *module;
    int (*load_binary)(struct linux_binprm *);
    bool (*core_dump)(struct coredump_params *);
    unsigned long min_coredump;
};
```

这张回调表把「可执行文件长什么样」从主流程里剥离了出去：ELF 处理器 `elf_format`、脚本处理器 `script_format` 与运行时可注册的 `binfmt_misc` 都只实现自己的 `load_binary`，内核不需要在 `execve()` 里写满格式判断。

`binfmt_misc` 是一个通过伪文件系统配置的注册表，往 `/proc/sys/fs/binfmt_misc/register` 写入一条规则，就可以按扩展名或文件头魔数把某种文件交给指定解释器，例如把 ARM64 的 ELF 交给 `qemu-aarch64-static`，或者把 Java 的 `.jar` 交给 `java`。

这条机制让跨架构运行容器镜像变得很方便，但它也是全局生效的：一条规则注册之后，宿主机上所有进程的 `execve()` 都会经过它，攻击者如果能控制注册表，就能把任意可执行格式重定向到自己的解释器，所以容器里开放 `binfmt_misc` 写入权限需要非常谨慎。

**格式处理器把「可执行文件」从一个固定格式变成了一个可注册的协议。**

这层抽象的价值在于可扩展性与可裁剪性：不需要的格式可以不编译进内核，用户态可以在运行时增加新格式，而代价是每次 `execve()` 多了一次链表遍历与间接调用，以及调试时「到底是哪个处理器拒绝了文件」缺少直接的观测接口。

当所有处理器都返回 `-ENOEXEC` 时，`execve()` 最终以 `ENOEXEC` 失败，这个错误码是最有辨识度的信号：文件既不是 ELF，也不是带 `#!` 的脚本，还没有被任何已注册格式认领。

格式识别之后，真正让旧进程变成新程序的是 `begin_new_exec()` 这一步，老版本内核里它对应 `flush_old_exec()`，两者的职责相同，只是新版本把更多的检查、凭证提交与状态复位集中到了这个函数里。

一旦进入 `begin_new_exec()` 并越过 `point_of_no_return`，装载就不可逆了：此后的任何失败都不能再以 `errno` 的形式返回给原来的程序，内核只能用致命信号结束进程，因为旧地址空间已经被拆掉，原程序的调用栈与返回地址都不复存在。

装载期间内核还会把 `current->in_execve` 置位，并调用 `check_unsafe_exec()` 检查是否有其它线程共享着文件表或者正通过 `ptrace` 观察当前进程；这些检查的目的是防止一次特权 `exec` 与线程共享状态之间出现竞争，它们和 `no_new_privs`、LSM 钩子一起，构成了内核在提交凭证之前的最后一道审查。

在提交点之前，`begin_new_exec()` 会先完成凭证切换：它根据可执行文件的模式位与文件能力计算新凭证，把 setuid、setgid 与 capabilities 的变更落到 `bprm->cred` 上，再检查这次装载是否属于 `secureexec`，以便在栈上设置 `AT_SECURE`。

紧接着它调用 `de_thread()` 清理线程组里的其它线程，把调用者变成线程组里唯一的执行流；如果调用 `execve()` 的不是组长线程，`de_thread()` 还会完成组长的交接，保证进程的 TGID 不发生变化。

然后 `exec_mmap()` 把进程的 `mm_struct` 切换到新地址空间，`do_close_on_exec()` 关闭所有设置了 `O_CLOEXEC` 的文件描述符，信号处置表、备用信号栈、`pdeath_signal` 与 robust futex 列表也在这里被复位或清空。

这些动作的顺序本身就是一条安全边界：线程必须先清干净才能换地址空间，文件描述符必须在切换前关闭，信号处理函数必须在新映像生效前重置，否则旧代码里的函数指针会留在新程序里被错误调用。

把这条路径画成一张流程图，从系统调用入口到提交点的每一步就能串起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["do_execveat_common：复制路径与参数"] --> B["do_open_execat：权限、noexec 与 ETXTBSY 检查"]
    B --> C["linux_binprm 与 prepare_binprm：读入 256 字节"]
    C --> D["search_binary_handler：遍历 formats 链表"]
    D -->|"匹配 elf_format 或 script_format"| E["load_binary 回调"]
    D -->|"全部返回 ENOEXEC"| X["execve 失败：ENOEXEC"]
    E --> F["begin_new_exec：越过 point_of_no_return"]
    F --> G["de_thread、exec_mmap、关闭 O_CLOEXEC 描述符"]
    G --> H["setup_new_exec 与入口寄存器设置"]
    H --> I["返回用户态：跳转到新入口"]
    F -.->|"提交点之后失败"| Y["致命信号终止进程，不再返回 errno"]
```

如上图所示，`search_binary_handler()` 负责「认格式」，`begin_new_exec()` 负责「提交」，两者之间是失败还能返回 `errno` 的最后窗口，而提交点之后的失败只会以进程被信号终止收场。

需要留意的是，`execve()` 失败并不总是意味着进程还能优雅地继续：在 `ENOEXEC`、`EACCES`、`ENOENT` 这些提交点之前的错误上，进程确实可以打印错误并 `_exit()`，但如果错误发生在映射或栈布置阶段，进程可能已经被拆掉了半个地址空间，只能等待退出。

这也是为什么我在讲 `fork()` 与 `execve()` 时反复强调错误处理：`execve()` 之后的那行 `perror` 不是装饰，而是告诉调用者「新程序没有跑起来，旧程序也回不去了」的唯一渠道。

版本差异在这条路径上体现得很明显：`begin_new_exec()` 与 `bprm->interpreter` 链是较新内核的重构结果，`flush_old_exec()`、`BINPRM_MAX_RECURSION` 这些名字属于老版本，读源码或者排查老系统上的装载问题时先确认内核版本，能省掉很多对不上号的困惑。

到这里，格式处理器已经把「该装载哪个文件」这件事定下来了，接下来要回答的是：ELF 文件里的哪些字节会被映射到新地址空间，哪些只留在磁盘上，以及这些映射如何对应到 `vm_area_struct`。

## ELF 的两套视图：段、节与内核如何映射

ELF 文件从磁盘上看是一串按固定布局排列的字节，最前面是 `Elf64_Ehdr` 头部，它给出魔数 `0x7f 'E' 'L' 'F'`、文件类型、目标架构、入口虚拟地址以及两张表的偏移与条目数。

`e_type` 区分可重定位目标文件 `ET_REL`、可执行文件 `ET_EXEC`、共享对象或位置无关可执行文件 `ET_DYN` 以及核心转储 `ET_CORE`，同一个装载器要面对的「可执行文件」通常只有后两类。

头部之后是程序头表，它由一组 `Elf64_Phdr` 组成，每一项描述一个段（Segment）；文件末尾或头部之后还可能有节头表，它由一组 `Elf64_Shdr` 组成，每一项描述一个节（Section）。

这两张表描述的是同一批字节，但划分依据完全不同：程序头表按「装载时需要的内存权限与布局」划分，节头表按「链接器与调试器关心的内容类型」划分。

你在终端里运行 `readelf -l` 看的是程序头表，运行 `readelf -S` 看的是节头表，同一个 `.text` 节会被包含在某个可读可执行的 `PT_LOAD` 段里，而 `.symtab`、`.debug_*` 这些节根本不会进入任何 `PT_LOAD` 段。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    H["ELF Header：入口、类型与两张表的偏移"] --> P["Program Header Table：段描述"]
    H --> S["Section Header Table：节描述"]
    P --> L1["PT_LOAD r-x：.text"]
    P --> L2["PT_LOAD r--：.rodata"]
    P --> L3["PT_LOAD rw-：.data 与 .bss"]
    P --> I["PT_INTERP：动态链接器路径"]
    P --> D["PT_DYNAMIC：重定位与依赖信息"]
    P --> R["PT_GNU_RELRO：重定位后只读区"]
    P --> T["PT_GNU_STACK：栈是否可执行"]
    S --> N["链接与调试节：.symtab、.debug_*（不映射）"]
```

如上图所示，程序头表是内核与动态链接器的地图，节头表是编译器、链接器与调试器的目录，把两者混为一谈，就会出现「为什么 `.bss` 不占磁盘却要占内存」「为什么 strip 之后程序还能跑但没法调试」这类困惑。

**ELF 的段是给装载器看的，节是给链接器和调试器看的。**

常见段类型里，`PT_LOAD` 承担真正的映射任务，内核遍历它把文件里的内容映射到进程地址空间；`PT_INTERP` 只在动态链接的程序里出现，保存的是动态链接器的路径字符串；`PT_DYNAMIC` 保存动态链接所需的重定位表、依赖库列表与符号表位置。

`PT_NOTE` 携带构建 ID、ABI 标签等附加信息，`PT_PHDR` 指出程序头表自身在内存中的位置，`PT_GNU_STACK` 声明栈是否需要可执行权限，`PT_GNU_RELRO` 圈出重定位完成后应当变成只读的区域。

一个典型的动态链接可执行文件通常有四个 `PT_LOAD` 段：只读可执行的代码段、只读的数据段、可读写的全局数据段，以及一个用于页对齐的尾部小段，段权限由 `p_flags` 里的 `PF_R`、`PF_W`、`PF_X` 决定。

```bash
$ readelf -S ./app | grep -E '\.interp|\.text|\.rodata|\.data|\.bss'
  [ 1] .interp   PROGBITS 0000000000000318 000318 00001c 00   A  0 0 1
  [13] .text     PROGBITS 0000000000001050 001050 0001a5 00  AX  0 0 16
  [23] .rodata   PROGBITS 0000000000002000 002000 00001b 00   A  0 0 4
  [24] .data     PROGBITS 0000000000004000 003000 000010 00  WA  0 0 8
  [25] .bss      NOBITS   0000000000004010 003010 000008 00  WA  0 0 1
```

输出里的标志列 `A`、`AX`、`WA` 分别表示分配、可执行与可写，而 `.bss` 的类型是 `NOBITS`，意思是它不占文件空间，只在文件里留下一个长度字段，装载时由内核补出匿名零页。

这就是段与节的第一层对应关系：`.text` 与 `.rodata` 进入只读或只读可执行的 `PT_LOAD`，`.data` 进入可写 `PT_LOAD`，`.bss` 落在同一个可写段的末尾但不从文件读取任何字节。

第二层对应关系是重定位相关的节：`.got` 与 `.got.plt` 保存全局偏移表与过程链接表的表项，启动时由动态链接器填上真实地址，之后再被 `PT_GNU_RELRO` 锁成只读；`.init_array` 保存全局构造函数指针，`ld.so` 完成重定位后会逐个调用。

第三层对应关系是不参与运行的节：`.symtab` 保存符号表，`.debug_*` 保存调试信息，它们只存在于磁盘上供链接器、`objdump`、`gdb` 与 `perf` 读取，`strip` 删除的正是这些节，所以剥离符号不会影响程序运行，只会让栈回溯与火焰图失去函数名。

把文件映射进地址空间的工作由 `fs/binfmt_elf.c` 里的 `load_elf_binary()` 完成，它会先校验程序头表的数量与总大小，再为每个 `PT_LOAD` 段调用 `elf_map()`。

在这之前，装载器会先分配一个新的 `mm_struct` 挂到 `bprm->mm` 上，后面每个 `PT_LOAD` 的映射都建立在这份新地址空间里，直到 `begin_new_exec()` 调用 `exec_mmap()` 才把 `current->mm` 切过去，旧地址空间则在引用计数归零后被释放。

`elf_map()` 最终落到 `vm_mmap()`，按页对齐后的虚拟地址与文件偏移建立 VMA，权限直接来自 `p_flags`，映射的文件指针指向这个 ELF 文件，于是每一页的缺失都会回到文件对应的页缓存上取数据。

这里有两个细节决定了「程序启动时并没有把整个二进制读进内存」：一是 VMA 只记录映射关系，页表项在第一次访问时才由缺页异常填充；二是同一份可执行文件被多个进程执行时，只读代码页在物理内存里通常只有一份，因为它们的 VMA 指向同一份 Page Cache。

**ELF 的映射是延迟建立页表项的，装载时只承诺布局，不搬运全部字节。**

关于缺页异常如何补齐这些页，我在 [[Linux/内存管理/03 缺页异常：一次内存访问的完整旅程|缺页异常]] 那一篇里已经完整讲过，而文件内容在内存中的居所与回写机制，则写在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 那一篇里。

`p_filesz` 与 `p_memsz` 的差值处理是 `.bss` 的来源：文件里有内容的部分只映射 `p_filesz`，超出部分由内核在同一个 VMA 里补成匿名零页，写入时再通过写时复制分配真实物理页。

映射完成后，地址空间里的每一段都对应一个 `vm_area_struct`，它的 `vm_start` 与 `vm_end` 给出虚拟地址范围，`vm_flags` 从 `p_flags` 转换而来，`vm_file` 指向可执行文件，`vm_pgoff` 记录段在文件中的页偏移。

```bash
$ head -n 5 /proc/12345/maps
561f2a4b0000-561f2a4b1000 r--p 00000000 08:01 1310737 /usr/bin/app
561f2a4b1000-561f2a4ba000 r-xp 00001000 08:01 1310737 /usr/bin/app
561f2a4ba000-561f2a4bb000 r--p 0000a000 08:01 1310737 /usr/bin/app
561f2a4bb000-561f2a4bd000 rw-p 0000b000 08:01 1310737 /usr/bin/app
7f8c2a000000-7f8c2a021000 rw-p 00000000 00:00 0      [heap]
```

把这几行与 `readelf -l` 的输出对照，你会发现权限列 `r--p`、`r-xp`、`r--p`、`rw-p` 正好对应四个 `PT_LOAD` 段的 `p_flags`，偏移列则是段在文件中的页偏移，`[heap]` 与后面的匿名映射来自 `brk()` 与 `mmap()`，不属于 ELF 文件本身。

`PT_GNU_STACK` 决定栈的权限：如果段标志带 `PF_X`，内核会把栈 VMA 标成可执行；现代编译器默认用 `-z noexecstack` 生成不带 `PF_X` 的段，栈溢出漏洞因此更难直接变成代码执行。

这项保护也有边界：老程序或者某些需要把代码写到栈上执行的运行时（例如一些 Lisp 实现、旧版 trampoline 优化）会显式要求可执行栈，在默认禁用可执行栈的系统上它们会立刻崩溃，排查时可以用 `readelf -l` 看 `GNU_STACK` 的权限位，或者用 `execstack` 工具查看与临时修改。

`PT_GNU_RELRO` 是另一条安全边界：这段区域在装载初期必须可写，因为动态链接器要把解析出的地址写进 `.got`，但在重定位完成后它必须变成只读，否则攻击者只要改写某个 GOT 表项，就能让下一次函数调用跳到任意地址。

内核在映射阶段按 `PT_LOAD` 建立权限，真正把 RELRO 区域锁成只读的是用户态的 `ld.so`，它在完成重定位之后对这段范围调用 `mprotect()`；开启 `-z relro -z now` 的完全 RELRO 会让 `.got.plt` 也在启动时一次解析完并一起进入只读区，代价是放弃延迟绑定、启动时要做更多符号解析。

**RELRO 的意义，是让重定位完成之后的函数指针表再也无法被改写。**

位置无关可执行文件（PIE）把这一切又往前推了一步：它被编译成 `ET_DYN`，装载时可以放在任意基址上，代码里对全局变量与函数的引用通过 RIP 相对寻址与重定位表完成，于是整个程序映像都能随 ASLR 一起随机化。

固定在低地址的 `ET_EXEC` 映像还有一个老问题：它与 `mmap_min_addr`、空指针解引用类漏洞的交互更多，攻击者面对的是一个可预测的装载基址；PIE 把基址挪到启动时随机挑选的位置之后，这类确定性被大幅削弱，这也是主流发行版推动默认 PIE 的原因之一。

现代发行版默认把可执行文件编译成 PIE，`/proc/sys/kernel/randomize_va_space` 设为 2 时，栈、`mmap` 区域、`brk` 堆、vDSO 与动态链接器的基址都会被随机化，设为 0 则全部关闭，设为 1 只随机化共享库与栈。

ASLR 不阻止漏洞存在，它只是把「猜测一个固定地址」的成本变成概率，依赖固定地址布局的老程序、需要确定性复现的调试场景或者某些自修改代码的运行时会要求关闭它，可以用 `setarch -R` 或 `personality(ADDR_NO_RANDOMIZE)` 临时做到，但这等于主动放弃一层防护。

讲到这里，ELF 的静态结构已经与内核的映射动作对上了：程序头表决定哪些字节进入内存、以什么权限进入，节头表决定链接器与调试器如何理解这些字节，而真正让动态链接程序跑起来的那一段路径，还缺一个把 `.dynamic` 交给用户的角色。

这个角色就是 `PT_INTERP` 指向的动态链接器，它既是内核装载的最后一个对象，也是用户态真正执行的第一个用户程序。

## 动态链接器：内核交出去的最后一棒

对一个动态链接的可执行文件，`PT_INTERP` 段里存着一个以 `NUL` 结尾的路径字符串，常见值是 `/lib64/ld-linux-x86-64.so.2`，内核在装载主程序的同时会把这个路径指向的文件也打开并映射进来。

关键的一步在于入口点的选择：内核并不跳到主程序的 `e_entry`，而是跳到动态链接器自己的入口，把主程序的真正入口放进栈上的辅助向量 `AT_ENTRY`，让链接器在完成初始化后自己跳过去。

于是 `execve()` 返回用户态之后执行的第一条指令属于 `ld.so`，不是你的 `main`；内核在完成两套映像的映射与栈的布置后退场，剩下的找依赖库、做重定位、初始化 TLS、运行构造函数、跳到程序入口，全部由用户态的链接器完成。

**动态链接器不是程序的附属品，而是内核交给用户态的第一棒。**

为了让链接器知道从哪里开始，内核在栈上布置了三组数据结构：`argv` 与 `envp` 两个以 `NULL` 结尾的字符串指针数组，以及一组由 `AT_*` 常量标识的键值对，通常称为辅助向量（Auxiliary Vector，`auxv`）。

```text
高地址
  "PATH=/usr/bin:..." 等环境变量字符串
  "/usr/bin/app" 等参数字符串
  AT_NULL
  AT_RANDOM=0x7ffd...  AT_HWCAP=...  AT_SYSINFO_EHDR=...
  ...更多 auxv 键值对...
  NULL
  envp[0] envp[1] ...
  NULL
  argv[0] argv[1] ...
  argc
低地址  rsp -> argc
```

上图是从高地址往低地址看的初始栈布局，内核在布置时先复制字符串，再压入 `auxv`、环境变量指针数组与参数指针数组，最后把 `argc` 放在栈顶，`rsp` 指向它。

这里需要纠正一个常见的说法：x86-64 System V ABI 要求内核在进入 `_start` 时把 `rsp` 按 16 字节对齐并指向 `argc`，而不是要求 `rsp % 16 == 8`；`% 16 == 8` 是 C 函数入口的约定，因为 `call` 指令会先把 8 字节返回地址压栈，两者相差的就是这条返回地址。

`auxv` 里最有用的几项分别是：`AT_PHDR`、`AT_PHENT`、`AT_PHNUM` 告诉链接器程序头表在内存中的位置与大小，`AT_ENTRY` 是主程序入口，`AT_BASE` 是动态链接器自己被装载到的基址，`AT_PAGESZ` 是页大小。

安全与性能相关的项还有几个：`AT_RANDOM` 提供 16 字节随机数，栈保护金丝雀与指针混淆的随机值就取自这里，每次 `exec` 都不同；`AT_HWCAP` 与 `AT_HWCAP2` 告诉用户态 CPU 支持哪些指令集扩展，`AT_SYSINFO_EHDR` 指向 vDSO，`AT_SECURE` 标记这次执行是否属于特权执行。

这些辅助向量既由内核填入，也被用户态的不同组件读取：glibc 的启动代码读 `AT_PHDR`、`AT_ENTRY` 与 `AT_RANDOM`，`ld.so` 读 `AT_BASE`、`AT_PHDR` 与 `AT_SECURE`，而 vDSO 的地址让 `gettimeofday()` 这类高频调用可以不陷入内核。

ASLR 在布置栈与映射段时就已经介入：栈顶会加一段随机偏移，`mmap` 区域的基址、动态链接器的装载地址与 PIE 主程序的基址都会被随机化，`AT_RANDOM` 的随机数池与地址随机化是两套独立机制，不要因为看到随机地址就以为 `AT_RANDOM` 在起作用。

把内核与动态链接器之间的交接画成时序图，就能看清「第一棒」是怎么交出去的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant K as 内核
    participant L as ld.so
    participant P as 主程序
    K->>K: 映射主程序 PT_LOAD 段
    K->>K: 映射 PT_INTERP 指向的 ld.so
    K->>K: 布置栈：argv、envp、auxv
    K->>L: 跳转到 ld.so 入口（AT_BASE）
    L->>L: 自举：重定位自身
    L->>L: 读取 DT_NEEDED，加载依赖库
    L->>L: 处理重定位表，填写 GOT 与 TLS
    L->>L: 调用 .init_array 中的构造函数
    L->>P: 跳转到 AT_ENTRY 指向的入口
    P->>P: _start -> __libc_start_main -> main
```

如上图所示，内核只负责把两套映像映射进来并摆好栈，链接器接手后先完成自举，再按依赖关系加载共享库、填表、初始化，最后才把控制权交给 `main`。

**内核只负责把两套映像映射进来，真正的链接工作全部发生在用户态。**

自举是链接器里最讲究顺序的一段：`ld.so` 在重定位自己之前不能安全地访问自己的全局变量与函数指针，因为那些地址还没有被修正，所以它的启动代码必须先用只依赖当前位置与少量寄存器的代码完成自我重定位。

依赖库的加载从 `.dynamic` 段里的 `DT_NEEDED` 表项开始，每一项是一个 `soname` 字符串，链接器先在 `DT_RPATH`、`LD_LIBRARY_PATH`、`DT_RUNPATH`、`/etc/ld.so.cache` 与默认库目录里按规则查找，再把找到的共享库映射进来。

查找顺序的优先级是容器与发行版里最容易出问题的地方：`DT_RPATH` 与 `DT_RUNPATH` 的先后、`LD_LIBRARY_PATH` 的覆盖范围、`/etc/ld.so.conf.d/` 里的目录与 `ldconfig` 生成的缓存，任何一层被改坏都会表现为「昨天还好好的程序今天报找不到 `.so`」。

较新的 glibc 还支持 `glibc-hwcaps` 子目录，让同一台机器上不同微架构可以各自选择优化过的库版本，这一机制与 `LD_LIBRARY_PATH` 无关，由动态链接器在搜索路径中按 CPU 特性自动挑选，排查「为什么这台机器加载了另一个 libc 实现」时值得先看 `/etc/ld.so.cache` 与 `ld.so --list` 的输出。

`soname` 是共享库在编译时写进 ELF 的正式名字，例如 `libcrypto.so.3`，程序链接时记下的是它而不是开发包里的 `libcrypto.so` 符号链接，这让同一版本内替换实现成为可能，也让主版本不兼容的问题推迟到了运行时。

粗粒度的 `soname` 不足以解决所有兼容问题，glibc 因此在符号层面引入了符号版本：同一个 `.so` 里可以同时存在 `memcpy@GLIBC_2.2.5` 与 `memcpy@@GLIBC_2.14` 两个版本，程序在链接时记录自己需要哪一个，运行时链接器再按版本匹配。

你可以用 `objdump -T` 或 `readelf --dyn-syms` 看到这类版本后缀，自己编写的共享库如果不写版本脚本，就享受不到这层保护，小版本之间删改符号仍然会在运行时炸出 `undefined symbol` 或者更隐蔽的 `symbol lookup error`。

重定位是链接器最核心的工作之一：编译阶段编译器不知道外部符号最终落在哪个地址，只在目标文件里留下重定位记录，链接器在启动时遍历这些记录，把真实地址写进 GOT、数据段或者代码里的指定位置。

常见的 x86-64 重定位类型包括 `R_X86_64_RELATIVE`（基址加固定偏移）、`R_X86_64_GLOB_DAT`（全局数据符号）、`R_X86_64_JUMP_SLOT`（PLT 跳转表项）与 `R_X86_64_COPY`（把共享库里的数据复制到可执行文件的数据段），每种类型对应不同的填表方式。

如果所有函数都在启动时解析，成百上千个符号会让程序启动明显变慢，于是有了延迟绑定：`PLT` 里每个表项初始指向链接器的解析桩，第一次调用时才真正查符号并把 `GOT` 项改写成真实地址，后续调用直接跳转。

延迟绑定的代价是 `GOT` 在运行期必须保持可写，这既给了攻击者改写函数指针的机会，也让进程的内存权限与「只读代码」的直觉不一致；`-z now` 或 `LD_BIND_NOW=1` 会让所有符号在启动时一次解析完，配合完全 RELRO 就能把 GOT 整体锁成只读。

所有依赖库的重定位完成之后，链接器会先运行主程序与依赖库的 `.preinit_array`、`.init_array` 里的构造函数，再跳到 `AT_ENTRY`，进入 glibc 的 `_start`，由它调用 `__libc_start_main()` 完成运行时初始化并最终调用 `main()`。

这也解释了一个常被问到的现象：C++ 程序里一个全局对象的构造函数在 `main` 之前执行，C 语言的 `__attribute__((constructor))` 函数也在 `main` 之前执行，它们最终都对应 `.init_array` 里的一个函数指针，由动态链接器按顺序调用。

你可以用 `readelf -d` 与 `LD_DEBUG` 观察这条链路，而不必真的运行一个来历不明的二进制。

```bash
$ readelf -d /usr/bin/app | grep NEEDED
 0x0000000000000001 (NEEDED) Shared library: [libc.so.6]
 0x0000000000000001 (NEEDED) Shared library: [libssl.so.3]

$ LD_DEBUG=libs,reloc ./app 2>&1 | head -n 12
     12345: find library=libc.so.6 [0]; searching
     12345:  trying file=/etc/ld.so.cache
     12345: calling init: /lib64/ld-linux-x86-64.so.2
```

这段输出里 `NEEDED` 只读 ELF 的动态段，不会执行任何代码；`LD_DEBUG` 则让动态链接器在运行时打印查找与重定位过程，是排查「加载了哪个库、为什么加载了旧版本」最直接的手段。

相比之下，`ldd` 虽然常用，却会以只打印依赖的方式启动动态链接器，某些实现或者某些情况下存在执行目标代码的风险，对来源不明的二进制更稳妥的做法是用 `readelf -d`、`objdump -p` 或者 `ld.so --list` 查看依赖。

动态链接还有一个与安全直接相关的变量集合：`LD_PRELOAD` 允许在程序启动前插入额外的共享库，`LD_LIBRARY_PATH` 改变库查找路径，`LD_AUDIT` 插入审计模块；这些变量在普通程序里是调试与性能分析工具，在特权程序里就是注入通道。

内核与 libc 对此的防线是 `AT_SECURE`：当这次执行被判定为 `secureexec`（典型情况是 setuid/setgid 生效或者文件能力发生提升），glibc 的启动代码会把 `LD_PRELOAD`、`LD_LIBRARY_PATH`、`LD_AUDIT` 等危险变量从环境中剔除，动态链接器也不会理睬它们。

静态链接在云原生时代重新流行，原因与三十年前正好相反：动态链接当年胜出靠的是节省磁盘与内存、共享库可以单独修复，而今天的机器内存充裕，容器镜像更在意的是「一个二进制就能跑、基础镜像可以小到只有几 MB」。

Go 语言默认把运行时与大部分依赖静态编进二进制，配合 `FROM scratch` 或者 `distroless` 基础镜像，镜像里可以没有 shell、没有包管理器、没有动态链接器，攻击面被压缩到只剩那个可执行文件；这种思路与 [[云原生/容器运行时与镜像原理/06 容器安全边界与沙箱容器——Capabilities、Seccomp 与 Kata、gVisor 架构对比|容器安全边界与沙箱容器]] 里讨论的最小化镜像原则是一致的。

静态链接的代价同样要交代清楚：程序不再自动获得系统 libc 的安全修复，需要重新编译；glibc 的 NSS（用户名、主机名解析）与 locale 在纯静态环境下会退化，需要额外打包解析模块；调试时也没有共享库的符号可以直接借用。

静态链接也不是非黑即白：`-static-pie` 让静态程序仍然保留位置无关的装载方式，Go 程序在启用 cgo 或者使用某些需要系统 libc 的包时会部分依赖动态链接，镜像里同样要准备对应的 `.so` 与动态链接器。

还有一个常见的误解是「静态链接没有动态链接器就一定不依赖内核」：Go 程序仍然通过 vDSO 与系统调用进入内核，仍然需要内核提供线程、内存管理与网络栈，也不可避免地要处理 `auxv`、TLS 与栈保护这些由内核布置的运行时前提。

从内核交出第一棒开始，程序的装载就从「映射字节」变成了「运行用户态代码」，而在这个交接前后，还有几类特殊的文件格式与安全语义需要单独处理。

## 解释器脚本、setuid 与一次装载的失败边界

当一个文件的前两个字节是 `#!` 时，`search_binary_handler()` 会轮到 `script_format` 接管，它的 `load_script()` 会把这一行解析成解释器路径与最多一个可选参数，然后重新构造一份 `argv` 再回到格式识别流程。

解析规则写在内核源码里非常直白：跳过 `#!` 之后的空格与制表符，读到空白或换行为止得到解释器路径，再把这一行剩余的部分当作一个整体参数，换行之后的内容与 `#!` 行里的多余空白都不会被当作解释器参数。

重整后的参数表是「解释器路径、可选参数、脚本路径、原 `argv[1]` 之后的所有参数」，对解释器来说它看到的第一个参数是被替换过的，而对脚本自身来说 `$0` 是脚本路径、`$1` 起才是调用者传入的参数，`$#` 不会因为这次替换凭空多出一个。

**shebang 的解析规则简单到近乎苛刻：一个解释器、一个可选参数、256 字节。**

这个 256 字节来自 `BINPRM_BUF_SIZE`，内核只读文件开头这么长的一段来识别格式与解析 `#!` 行，如果解释器路径太长、或者 `#!` 行在缓冲区里找不到换行且解释器路径无法确定结束位置，`load_script()` 会直接返回 `ENOEXEC`，表现就是「脚本明明存在，执行却报 Exec format error」。

```bash
$ head -n 1 script.sh
#!/usr/bin/python3 -u
$ head -c 20 script.sh | od -An -tc
# ! / u s r / b i n / p y t h o n 3
```

上面这个例子里的 `-u` 会作为一个整体参数传给 `/usr/bin/python3`，而 `#!/usr/bin/env python3 -u` 会让 `env` 把 `python3 -u` 当作一个参数去查找程序名，通常直接失败；需要多个参数时，较新的 coreutils 提供了 `env -S` 来拆分参数，但这已经属于 `env` 的能力而不是内核 shebang 的能力。

`#!/usr/bin/env python3` 这种写法流行，是因为它把解释器的查找交给运行时的 `PATH`，在虚拟环境与多版本共存时很方便；代价是脚本最终用到哪个解释器取决于调用者的环境，在安全敏感的场景里，硬编码绝对路径更可控。

解释器本身也可以是脚本，从而形成链式解释：内核会把前一次解析出的解释器再交给格式处理器，由它继续解析下一层 `#!`，历史上 `BINPRM_MAX_RECURSION` 给这条链设过 4 层的上限，超过上限时返回 `ELOOP`，防止一个脚本把自己当成解释器把内核栈耗尽。

2012 年的一次修复把超过递归上限的返回值从 `ENOEXEC` 改成了 `ELOOP`，原因是 shell 拿到 `ENOEXEC` 时会尝试把文件当作普通 shell 脚本重新执行，链式失败会因此变成一连串重复装载；后续版本对解释器链的表示做过重构，具体上限与实现细节随版本变化，但排查深层嵌套脚本时 `ELOOP` 仍然是最直接的信号。

与脚本相关的另一条边界是 setuid：内核对 `#!` 脚本上的 setuid 与 setgid 位一律忽略，即使脚本文件本身带有这两位、所在挂载点也没有 `nosuid`，执行它也不会获得文件所有者或者所有组的权限。

原因并不复杂：脚本的解释过程会重新读取文本、环境变量与参数，内核无法保证解释器看到的内容与它校验过的内容一致，与其留下一扇难以验证的门，不如直接让脚本上的这两位不参与凭证计算。

需要特权的自动化任务通常要写一个很小的 C 包装器作为 setuid 二进制，由它去调用脚本或者完成关键动作，但这个包装器本身必须严格校验参数、环境变量与文件路径，否则漏洞只是从脚本挪到了包装器里。

真正让 setuid 生效的路径在二进制文件上：内核在装载过程中读取文件模式位，如果发现 `S_ISUID` 或 `S_ISGID` 且挂载点允许，就把有效用户 ID、有效组 ID 以及文件能力写进 `bprm->cred`。

凭证的切换发生在 `begin_new_exec()` 越过提交点之后、新映像真正开始执行之前，这一顺序保证了两件事：装载中途失败时旧程序不会带着新凭证继续运行，而装载成功后用户态代码看到的就是已经切换完成的凭证与 `AT_SECURE` 标志。

**setuid 位改变的是凭证，而不是进程身份；凭证切换到新映像的提交点之后才生效。**

挂载选项 `nosuid` 与 `noexec` 是这层语义的补充：前者让挂载点下的 setuid 位失效，后者让挂载点下的文件不能被执行；容器与安全加固场景里经常把 `/tmp`、`/dev/shm` 挂成 `nosuid,noexec,nodev`，目的就是让写入这些目录的恶意文件失去直接执行与提权的捷径。

`noexec` 并不是一道密不透风的墙：只要系统里存在一个位于可执行文件系统上的解释器，攻击者仍然可以用 `python /tmp/evil.py` 的方式让解释器读取并执行那个脚本，被 `execve()` 的是解释器本身，`noexec` 对脚本内容不起作用。

同样的道理，setuid 脚本的限制也提醒我们：脚本的「被解释」特性决定了它与二进制在权限模型上不能完全等价，所以安全边界应该由 `noexec`、`nosuid`、`nodev`、最小能力集与 LSM 策略共同承担，而不是把希望寄托在单一开关上。

`execve()` 还会保留 seccomp 过滤器与 `no_new_privs` 标志，这意味着一个被沙箱收紧的进程再执行任何程序，仍然带着同一套系统调用白名单与提权禁令；想通过 `exec` 换一个程序来逃出沙箱是行不通的，这也是容器运行时把 seccomp 与 `no_new_privs` 放在进程树根部的理由。

特权装载还会改变进程的 `dumpable` 属性：默认情况下 setuid 之后内核会把进程标记为不可 dump，避免把提权进程的内存与凭据写进 core 文件，`fs.suid_dumpable` 与 `prctl(PR_SET_DUMPABLE)` 可以调整这一行为，调整之前要清楚 core 文件里可能包含密钥与内存数据。

解释完脚本与 setuid，我们再看装载失败时用户能看到的错误码，它们分别对应这条路径上的不同关口。

`ENOENT` 最常见的原因有两类：可执行文件本身不存在，或者动态链接器 `PT_INTERP` 指定的路径不存在；容器里最经典的误判就是「入口文件明明在，却报 `no such file or directory`」，根因通常是基础镜像里缺少动态链接器，或者二进制是为 glibc 编译的却跑在 musl 的 Alpine 镜像里。

排查这类问题可以先看文件类型与解释器：用 `file` 看它是静态还是动态链接、`readelf -l` 看 `PT_INTERP` 是否指向一个镜像里存在的路径，再用 `readelf -d` 看它依赖哪些 `.so`，这些操作都不执行目标程序，比直接 `ldd` 更安全。

`EACCES` 则通常与权限有关：文件缺少执行位、挂载点带 `noexec`、路径上某一层目录缺少搜索权限，或者文件的执行被 LSM 策略拒绝；容器里挂载卷时父目录权限配置错误导致的 `EACCES` 非常常见。

`ENOEXEC` 表示格式识别失败：文件既不是合法 ELF，也没有可用的 `#!` 行，或者 `#!` 行本身因为长度、缺少换行、解释器路径被截断而无法解析；此时用 `file` 看类型、用 `head -c 256` 看头部通常就能确认。

`ETXTBSY` 是另一类高频错误：内核在打开可执行文件时调用 `deny_write_access()` 增加写入计数，如果这个文件已经正被某个进程以写方式打开，`execve()` 就会返回 `ETXTBSY`，经典的触发场景就是「升级时直接 `cp` 覆盖正在运行的程序」。

正确的升级做法是先把新版本写到同目录的临时文件，再用 `rename()` 原子替换目标路径：`rename` 改变的是目录项，不触碰正在运行的旧 inode，旧进程继续执行旧映像，新启动的进程拿到新映像，`dpkg`、`rpm` 与容器镜像的原地升级都建立在这个模式上。

另一个常见错误是 `E2BIG`：参数与环境变量总长度超过 `ARG_MAX`，或者单个参数超过 `MAX_ARG_STRLEN`；在 `find` 的结果直接作为参数传给另一个命令时最容易触发，解决办法是用 `xargs` 分批传递、改用管道或者 `-print0` 配合 `xargs -0`。

`ELOOP`、`ENOMEM`、`EMFILE` 这些错误分别对应解释器递归、地址空间或页表分配失败、以及打开的 fd 数量达到 `RLIMIT_NOFILE`；把它们与 `execve()` 的调用上下文放在一起看，大多数装载故障都能归到「文件、解释器、权限、资源」这四类里的某一类。

把前面这些失败分支收敛成一张图，排查时就可以按入口顺序逐层排除。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["调用 execve 或 execveat"] --> B{"open_exec 成功？"}
    B -->|"否"| E1["ENOENT、EACCES 或 ETXTBSY"]
    B -->|"是"| C{"search_binary_handler 认出格式？"}
    C -->|"否"| E2["ENOEXEC"]
    C -->|"是"| D{"进入 begin_new_exec 提交点？"}
    D -->|"尚未越过"| E3["仍可返回 errno：E2BIG、ENOMEM、ELOOP"]
    D -->|"已经越过"| F["失败只能以致命信号终止进程"]
    D -->|"成功"| G["返回用户态：入口为 ld.so 或程序入口"]
```

如上图所示，错误码能告诉你失败发生在打开阶段、格式识别阶段还是提交之后的映射阶段，而「提交点之后失败只能用信号收场」这一条，解释了为什么有些 `execve()` 故障在日志里只剩一个 `SIGSEGV` 或者 `ENOEXEC`，看不到完整的系统调用返回。

观测装载过程最直接的工具是 `strace`，它会把 `execve()` 的参数、返回值与紧随其后的 `openat()` 全部打印出来；如果程序是动态链接的，内核不会二次 `execve` 动态链接器，而是直接映射并跳转，所以看到 `execve("/lib64/ld-linux...")` 往往意味着某处又在 exec 链接器本身。

```bash
$ strace -f -e trace=execve,openat ./app 2>&1 | head -n 8
execve("./app", ["./app"], 0x7ffd3c2a /* 42 vars */) = 0
openat(AT_FDCWD, "/etc/ld.so.cache", O_RDONLY|O_CLOEXEC) = 3
openat(AT_FDCWD, "/lib/x86_64-linux-gnu/libc.so.6", O_RDONLY|O_CLOEXEC) = 3
```

对全局范围内的装载失败，可以用 `bpftrace` 挂在系统调用的返回点按进程名聚合失败次数，这样不用预先知道该盯哪个进程，也能发现反复重启、每次都在装载阶段失败的组件。

```bash
$ bpftrace -e 'tracepoint:syscalls:sys_exit_execve /args->ret < 0/ {
    printf("%s failed: %d\n", comm, args->ret);
}'
```

最后，把 `execve()` 成功之后保留与重置的边界逐项收拢：保留的是 PID、TGID、进程组、会话、命名空间、cgroup 归属、资源限制、nice 值与 CPU 亲和性、当前工作目录、根目录、umask、信号掩码、定时器以及没有设置 `O_CLOEXEC` 的文件描述符。

重置或丢弃的是整个地址空间与所有内存映射、线程组里的其它线程、信号处置函数（`SIG_IGN` 保留）、挂起的信号、备用信号栈、robust futex 列表、`pdeath_signal` 以及所有设置了 `O_CLOEXEC` 的描述符；共享内存对象本身不会因为映射被丢弃而消失，`/dev/shm` 里的对象需要显式 `shm_unlink()`。

这些保留项与重置项的组合，正是容器运行时最依赖的性质：`runc` 在完成命名空间与 cgroup 设置之后，用 `execve()` 把 `runc init` 换成容器入口程序，进程号、cgroup 归属、命名空间全部原样保留，容器身份不因换了程序而改变，这条链路我在 [[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|容器的本质]] 那一篇里也讲过。

如果把 `execve()` 只看成「加载器」，你很容易忽略它其实定义了「什么算同一个进程」的答案：换掉的是程序映像，留下的是进程身份，这条分界线把 `fork()`、shell 的重定向、作业控制、setuid 与容器的入口进程串成了同一个模型。

**一次 exec 之后仍然留在地图上的一切，恰好定义了「同一个进程」的边界。**

关于文件权限、能力集与挂载选项如何共同约束这条边界，我在 [[Linux/文件系统与存储/10 文件系统的安全边界——权限、ACL 与 Capabilities|文件系统的安全边界]] 那一篇里会继续展开。

理解到这一层，装载失败、解释器缺失、setuid 失效与容器入口异常这些看似分散的问题，就可以放回同一条「文件打开、格式识别、地址空间提交、凭证切换」的路径上逐个定位。

## 总结

在今天这篇文章中，我为你详细讲解了 `execve()` 的内核路径、ELF 的程序头表与节头表、动态链接器的交接过程，以及脚本与 setuid 这些装载边界。

回顾整条主线，我们先从 `fork()` 之后的空壳出发，理解了 `exec` 家族六个函数为什么最终都落到 `execve()`，以及「成功不返回」如何决定了错误处理的写法；接着进入内核，沿着 `linux_binprm`、`linux_binfmt` 与 `search_binary_handler()` 看清格式处理器如何把装载工作与格式细节解耦，也看清了 `begin_new_exec()` 之后的提交点为什么不可逆。

然后我们回到磁盘上的 ELF 文件，把程序头表与节头表分开，把段映射到 VMA、把 `.bss` 与匿名零页对上，把 `PT_GNU_STACK`、`PT_GNU_RELRO` 与 ASLR 放回安全边界里；最后沿着 `PT_INTERP`、`auxv`、初始栈、`ld.so` 自举、重定位与延迟绑定走完用户态的最后一棒，并落到 shebang、setuid、`ETXTBSY`、`ARG_MAX` 与常见错误码上。

**程序加载的本质，是把磁盘上的一个映像变成一组 VMA、一段布置好的栈和一次寄存器交接，而 `execve()` 换掉的是程序映像，留下的是进程身份。** 理解了这条边界，`fork()` 与 `execve()` 的两段式、shell 的重定向、setuid 的凭证切换与容器的入口进程，就不再是彼此孤立的知识点。

在下一篇文章中，我会接着讲 [[Linux/进程与调度/05 进程的终结与善后——exit、wait 与僵尸进程|exit、wait 与僵尸进程]]，看这个被替换过灵魂的进程如何走完 `do_exit()` 的最后一段路，以及父进程为什么必须为它收尸。

## 参考资料

1. Linux 内核源码, `fs/exec.c`、`fs/binfmt_elf.c`、`fs/binfmt_script.c`、`fs/binfmt_misc.c`、`include/linux/binfmts.h`: https://github.com/torvalds/linux
2. Linux man-pages, *execve(2)*、*execveat(2)*、*exec(3)*、*elf(5)*、*ld.so(8)*: https://www.kernel.org/doc/man-pages/
3. Linux Kernel Documentation, *binfmt_misc*: https://docs.kernel.org/admin-guide/binfmt-misc.html
4. System V Application Binary Interface, AMD64 Architecture Processor Supplement: https://gitlab.com/x86-psABIs/x86-64-ABI
5. Tool Interface Standard, *Executable and Linkable Format (ELF) Specification v1.2*, 1995.
6. John R. Levine, *Linkers and Loaders*, Morgan Kaufmann, 1999, Chapters 5–6.
7. Michael Kerrisk, *The Linux Programming Interface*, No Starch Press, 2010, Chapters 27–28.
8. Ulrich Drepper, *How To Write Shared Libraries*, 2011: https://www.akkadia.org/drepper/dsohowto.pdf
