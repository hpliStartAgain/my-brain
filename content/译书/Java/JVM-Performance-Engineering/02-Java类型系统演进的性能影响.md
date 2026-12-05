---
title: "Java类型系统演进的性能影响"
date: 2026-05-12
tags: [Java, JVM, 性能优化]
aliases: [Performance Implications of Java's Type System Evolution]
---

# 第2章 Java类型系统演进的性能影响

以及 C/C++11 原子操作。这些标准定义了线程如何通过内存进行交互，以及它们可以执行哪些原子操作。这一特性增强了需要频繁变量访问的应用程序的性能和可扩展性。

Java 11 到 Java 17 中引入的 switch 表达式和密封类，提供了更具表现力和更简洁的代码编写方式，减少了出错的可能性并提高了代码的可读性。最近，Project Valhalla 的持续工作旨在引入内联类和基本类型的泛型支持。这些特性预计将通过减少对象的内存占用和启用扁平化数据结构来显著提高 Java 应用程序的可扩展性——扁平化数据结构通过以更紧凑的格式存储数据来提高内存效率和性能，既减少了内存使用量，又提高了缓存效率。

在第1章"Java 的性能演进：语言与虚拟机"中，我们探讨了 Java（包括语言和 JVM）的性能演进。有了这个背景，现在让我们深入探讨 Java 的类型系统，并构建类似的演进时间线。

## J2SE 5.0 之前的 Java 基本类型和字面量

基本数据类型，连同对象类型和数组，构成了 Java 中最简单类型系统的基础。Java 为这些基本类型保留了关键字，例如用于整数类型的 `int`、`short`、`long` 和 `byte`。浮点数使用 `float` 和 `double` 关键字；`boolean` 表示布尔类型；`char` 用于字符。`String` 对象本质上是字符组，并且具有不可变性；它们在 Java 中有自己的类：`java.lang.String`。各种整数和浮点数类型根据其大小和范围进行区分，如表 2.1 所示。

表 2.1 Java 基本数据类型

| 数据类型 | 关键字 | 大小 | 范围* |
|---|---|---|---|
| 字符型 | char | 16 位 Unicode | `\u0000`–`\uffff` |
| 布尔型 | boolean | 不适用 | true 或 false |
| 字节型 | byte | 8 位有符号 | -128 < b ≤ 127 |
| 短整型 | short | 16 位有符号 | -32768 < s ≤ 32767 |
| 整型 | int | 32 位有符号 | (-2^31)–(2^31 – 1)* |
| 长整型 | long | 64 位 | (-2^63)–(2^63 – 1) |
| 单精度浮点型 | float | 32 位单精度 | 见 [1] |
| 双精度浮点型 | double | 64 位双精度 | 见 [1] |

> *范围为 J2SE 5.0 之前的定义。

在 Java 中使用基本类型有助于提高应用程序的性能和可扩展性。基本类型比它们的包装类对应物（即封装基本类型的对象）更节省内存。因此，使用基本类型可以带来更高效的代码执行。

对于某些基本类型，Java 可以处理字面量，这些字面量将基本类型表示为特定的值。以下是 J2SE 5.0 之前可接受的一些字面量示例：

```java
String wakie = "Good morning!";
char beforeNoon = 'Y';
boolean awake = true;
byte b = 127;
short s = 32767;
int i = 2147483647;
```

在上述示例中，`"Good morning!"` 是一个字符串字面量。类似地，`'Y'` 是字符字面量，`true` 是布尔字面量，而 `127`、`32767` 和 `2147483647` 分别是字节、短整型和整型字面量。

Java 中另一个重要的字面量是 `null`。虽然它不与任何对象或类型关联，但 `null` 用于表示不可用的引用或未初始化的状态。例如，字符串对象的默认值为 `null`。

## J2SE 5.0 之前的 Java 引用类型

Java 引用类型与基本数据类型截然不同。在 J2SE 5.0 之前，有三种类型的引用：接口（interface）、可实例化类（instantiable class）和数组（array）。接口为属性和方法定义功能规范，而可实例化类（不包括主要包含静态方法且不打算被实例化的工具类）实现接口以定义属性和方法，并描述对象行为。数组是固定大小的数据结构。在 Java 中使用引用类型有助于提高 Java 应用程序的可扩展性，因为使用接口、可实例化类和数组可以带来更加模块化和可维护的代码。

### Java 接口类型

接口为那些可能原本不相关的类中实现的方法提供了基础。接口可以指定代码执行，但不能包含任何可执行代码。以下是一个简化示例：

```java
public interface WakeupDB {
    int TIME_SYSTEM = 24;
    void setWakeupHr(String name, int hrDigits);
    int getWakeupHr(String name);
}
```

在这个示例中，`setWakeupHr` 和 `getWakeupHr` 都是抽象方法。如你所见，这些抽象方法中没有实现细节。我们将在讨论 Java 8 时重新审视接口方法。就目前而言，由于本节只涵盖到 J2SE 5.0 的类型演进，只需知道每个实现该接口的类都必须包含这些接口方法的实现细节即可。例如，一个实现 `WakeupDB` 的类 `DevWakeupDB` 需要实现 `setWakeupHr()` 和 `getWakeupHr()` 两个方法，如下所示：

```java
public class DevWakeupDB implements WakeupDB {
    // ...
    public void SetWakeupHr(String name, int hrDigits) {
        // ...
    }
    public int getWakeupHr(String name) {
        // ...
    }
    // ...
}
```

前面的示例还包含了一个 `TIME_SYSTEM` 的声明。在接口中声明的常量隐含地被视作 `public`、`static` 和 `final`，这意味着它始终对所有实现该接口的类可访问，且不可变。

图 2.1 是一个简单的类图，其中 `DevWakeupDB` 是实现 `WakeupDB` 接口的类。`setWakeupHr` 和 `getWakeupHr` 方法在 `WakeupDB` 接口中定义，并在 `DevWakeupDB` 类中实现。`TIME_SYSTEM` 属性也是 `WakeupDB` 接口的一部分。

图 2.1 展示接口的类图

```mermaid
%%{init: {'theme': 'dracula'}}%%
classDiagram
    class WakeupDB {
        <<interface>>
        +int TIME_SYSTEM
        +setWakeupHr(String name, int hrDigits)*
        +getWakeupHr(String name)*
    }
    class DevWakeupDB {
        +setWakeupHr(String name, int hrDigits)
        +getWakeupHr(String name)
    }
    WakeupDB <|-- DevWakeupDB
```

> ▲ 上图根据原文 Figure 2.1 标题和上下文推测绘制，原文为英文截图。

### Java 类类型

在 Java 类型系统中，类定义了一个自定义的聚合数据类型，可以包含异构数据。Java 类封装了数据和行为，并作为创建对象的蓝图或模板。对象具有属性（也称为字段或实例变量），用于存储关于对象本身的信息。对象还具有方法，这些方法可以对对象的数据执行操作。让我们看一个使用 Java SE 5.0 之前编码技术的示例，其中包含显式的字段和对象声明：

```java
class MorningPerson {
    private static boolean trueMorn = false;
    private static boolean Day(char c) {
        return (c == 'Y');
    }
    private static void setMornPers() throws IOException {
        System.out.println("Did you wake up before 9 AM? (Y/N)");
        trueMorn = Day((char) System.in.read());
    }
    private static void getMornPers() {
        System.out.println("It is " + trueMorn + " that you are a morning person");
    }
    public static void main(String[] args) throws IOException {
        setMornPers();
        getMornPers();
    }
}
```

这个示例展示了一个包含四个方法 `Day()`、`setMornPers()`、`getMornPers()` 和 `main()` 的类 `MorningPerson`。有一个名为 `trueMorn` 的静态布尔类字段，用于存储 `MorningPerson` 对象的布尔值。每个对象都可以访问这个副本。类字段初始化如下：

```java
private static boolean trueMorn = false;
```

如果我们没有初始化该字段，它将被默认初始化为 `false`，因为所有声明的字段都有基于其数据类型的默认值。

以下是根据输入字符产生的两种输出：

```
$ java MorningPerson
Did you wake up before 9 AM? (Y/N)
N
It is false that you are a morning person
$ java MorningPerson
Did you wake up before 9 AM? (Y/N)
Y
It is true that you are a morning person
```

### Java 数组类型

与类类似，Java 中的数组被视为聚合数据类型。然而，与类不同的是，数组存储同构数据，这意味着数组中的所有元素必须是相同的类型。让我们使用简单的声明和用法语法来考察 Java 数组类型。

```java
public class MorningPeople {
    static String[] peopleNames = {"Monica ", "Ben ", "Bodin ", "Annika"};
    static boolean[] peopleMorn = {false, true, true, false};
    private static void getMornPeople() {
        for (int i = 0; i < peopleMorn.length; i++) {
            if (peopleMorn[i]) {
                System.out.println(peopleNames[i] + "is a morning person");
            }
        }
    }
    public static void main (String[] args){
        getMornPeople();
    }
}
```

此示例包含两个一维数组：一个 `String[]` 数组和一个 `boolean[]` 数组，每个都包含四个元素。在 `for` 循环中，访问了 `string.length` 属性，该属性提供数组中元素的总数。预期输出如下：

```
Ben is a morning person
Bodin is a morning person
```

数组提供了对同一类型多个元素的高效访问。因此，例如，如果我们想根据星期几来查找早起的人，我们可以将一维布尔数组修改为多维数组。在这个新数组中，一个维度（例如列）表示一周中的天数，而另一个维度（行）表示人员。这种结构可以如表 2.2 所示进行可视化。

表 2.2 多维数组

| 姓名 | 周日 | 周一 | 周二 | 周三 | 周四 | 周五 | 周六 |
|---|---|---|---|---|---|---|---|
| Monica | False | False | True | True | True | True | False |
| Ben | False | True | True | True | True | True | True |
| Bodin | True | True | True | True | True | True | False |
| Annika | False | True | True | True | True | True | True |

这将帮助我们获取更多信息，例如，我们不会在周六、周日或周一早上打扰 Monica。

## J2SE 5.0 到 Java SE 8 期间 Java 类型系统的演进

J2SE 5.0 为 Java 类型系统带来了重大增强，包括泛型（generics）、自动装箱（autoboxing）、注解（annotations）和枚举（enumerations）。注解和枚举都是 Java 新增的引用类型。

### 枚举

枚举提供了一种表示一组相关对象的方式。例如，要列出德克萨斯州奥斯汀地区常见的环境过敏原，我们可以定义一个枚举如下：

```java
enum Season {
    WINTER, SPRING, SUMMER, FALL
}
enum Allergens {
    MOLD(Season.WINTER),
    CEDAR(Season.WINTER),
    OAK(Season.SPRING),
    RAGWEED(Season.FALL),
    DUST(Season.WINTER);
    private Season season;
    Allergens(Season season) {
        this.season = season;
    }
    public Season getSeason() {
        return season;
    }
}
```

枚举通过提供类型安全的方式来定义一组固定的相关对象，从而增强了类型系统。这可以提高代码的可读性、可维护性和安全性。此外，向枚举添加行为和关联数据的能力增加了代码的灵活性和表现力。

### 注解

注解（也称为元数据）是以 `@` 符号为前缀的修饰符。用户可以像声明接口一样声明自己的注解类型。注解类型可以有方法，称为注解类型元素。但是，注解类型元素不能有任何参数。让我们看一个示例：

```java
public @interface BookProgress {
    int chapterNum();
    String startDate(); // 格式: "YYYY-MM-DD"
    String endDate();   // 格式: "YYYY-MM-DD"
    boolean submittedForReview() default false;
    int revNum() default 0;
    String[] reviewerNames();   // 审阅人姓名列表
    boolean[] reReviewNeeded(); // 对应 reviewerNames，指示是否需要重新审阅
}
```

在这个示例中，我们定义了一个名为 `BookProgress` 的注解类型。现在我们可以使用 `BookProgress` 注解类型并为元素提供值，如下所示：

```java
@BookProgress(
    chapterNum = 2,
    startDate = "2018-01-01",   // 格式: "YYYY-MM-DD"
    endDate = "2021-02-01",     // 格式: "YYYY-MM-DD"
    submittedForReview = true,
    revNum = 1,
    reviewerNames = {"Ben", "Greg", "Charlie"},
    reReviewNeeded = {true, true, false} // 每个布尔值按相同顺序对应一个审阅人
)
public class Chapter2 {
    // 章节内容...
}
```

注解通过提供一种将元数据附加到各种程序元素的方式来增强类型系统。虽然注解本身不直接影响程序性能，但它们使工具和框架能够执行额外的检查、生成代码或提供运行时行为。这有助于提高代码质量、可维护性和效率。

### 其他值得注意的增强（Java SE 8）

正如第1章所讨论的，Java 语言提供了一些预定义的注解类型，例如 `@SuppressWarnings`、`@Override` 和 `@Deprecated`。Java SE 7 和 Java SE 8 分别引入了两个更多的预定义注解类型：`@SafeVarargs` 和 `@FunctionalInterface`。还有一些应用于其他注解的注解，称为元注解。

在 Java SE 8 中，泛型更进一步，通过"目标类型"推断帮助编译器推断参数类型。此外，Java SE 8 引入了类型注解，将注解的用法从仅用于声明扩展到任何使用类型的位置。让我们看一个如何利用 Java SE 8 的"广义目标类型推断"的示例：

```java
HashMap<@NonNull String, @NonNull List<@Readonly String>> allergyKeys;
```

在这段代码片段中，`@NonNull` 注解用于指示 `allergyKeys` HashMap 的键和值永远不应为 `null`。这有助于在运行时防止 `NullPointerException`。假设的 `@Readonly` 注解用于 `List` 的 `String` 元素，指示这些字符串不应被修改。这在您希望确保 HashMap 中数据完整性的情况下非常有用。

在这些增强的基础上，Java SE 8 引入了另一个重要特性：Lambda 表达式。Lambda 表达式为 Java 语言带来了新的表现力和简洁性，特别是在函数式编程的上下文中。

这一演进的 key 方面是"目标类型推断"的概念。在 Lambda 表达式的上下文中，目标类型推断指的是编译器从其目标上下文中推断 Lambda 表达式类型的能力。目标上下文可以是变量声明、赋值、返回语句、数组初始化器、方法或构造函数调用，或者三元条件表达式。

例如，我们可以使用 Lambda 表达式根据季节对过敏原进行排序：

```java
List<Allergens> sortedAllergens = Arrays.stream(Allergens.values())
    .sorted(Comparator.comparing(Allergens::getSeason))
    .collect(Collectors.toList());
```

在这个示例中，Lambda 表达式 `Allergens::getSeason` 是一个方法引用，等效于 Lambda 表达式 `allergen -> allergen.getSeason()`。编译器使用目标类型 `Comparator<Allergens>` 来推断 Lambda 表达式的类型。

Java SE 7 和 Java SE 8 还引入了几项其他增强，例如使用下划线 `_` 字符在数字字面量中分隔数字，以提高代码可读性。Java SE 8 增加了将 `int` 类型用于无符号 32 位整数（范围：0 到 2^32 – 1）的能力，并将接口类型扩展为包含静态方法和默认方法，以及方法声明。这些增强通过提供带有自己实现的默认方法和静态方法，使实现接口的现有类受益。

让我们看一个如何使用接口增强的示例：

```java
public interface MorningRoutine {
    default void wakeUp() {
        System.out.println("Waking up...");
    }
    void eatBreakfast();
    static void startDay() {
        System.out.println("Starting the day!");
    }
}
public class MyMorningRoutine implements MorningRoutine {
    public void eatBreakfast() {
        System.out.println("Eating breakfast...");
    }
}
```

在这个示例中，`MyMorningRoutine` 是实现 `MorningRoutine` 接口的类。它提供了自己的 `eatBreakfast()` 方法实现，但从接口继承了默认的 `wakeUp()` 方法。`startDay()` 方法可以直接从接口调用，如下所示：`MorningRoutine.startDay();`。

Java SE 8 中的这些增强为接口提供了更大的灵活性和可扩展性。静态方法和默认方法的引入使接口能够具有具体实现，在某些情况下减少了对抽象类的需求，并支持更好的代码组织和可重用性。

## Java 9 和 Java 10 的类型系统演进

### 变量句柄类型引用

Java 9 中引入的 VarHandle（变量句柄）为开发人员提供了一种通过句柄访问变量的新方式，提供了无需 `java.util.concurrent.atomic` 的无锁访问。以前，对于需要快速内存操作（如字段和元素的原子更新或预取）的场景，核心 API 开发人员或性能工程师通常使用 `sun.misc.Unsafe` 来调用 JVM 内联函数。

随着 VarHandle 的引入，MethodHandles[^1] API 得到了更新，并且在 JVM 和编译器层面进行了更改以支持 VarHandle。VarHandle 本身由 `java.lang.invoke.VarHandle` 类表示，该类使用签名多态方法。签名多态方法可以根据参数的运行时类型具有多个定义。这使得动态分发成为可能，在运行时选择适当的实现。

[^1]: "Class MethodHandles." https://docs.oracle.com/javase/9/docs/api/java/lang/invoke/MethodHandles.html

这些方法通常利用泛型类型，促进了代码的可重用性和灵活性。此外，VarHandle 作为签名多态方法的示例，可以处理多个调用点并支持各种返回类型。

变量访问模式可以根据其类型分类如下：

1. **读取访问**（例如 `getVolatile`）：用于以 volatile 内存排序效果读取变量。
2. **写入访问**（例如 `setVolatile`）：用于以释放内存排序效果更新变量。
3. **读取-修改-写入访问**（例如 `compareAndExchange`、`getAndAddRelease`、`getAndBitwiseXorRelease`）：包含三种类型：
   a. **原子更新**：用于对变量执行以 volatile 内存排序的比较并设置操作。
   b. **数值原子更新**：用于执行 get-and-add，更新时具有释放内存排序效果，读取时具有获取内存排序效果。
   c. **按位原子更新**：用于执行 get-and-bitwise-xor，更新时具有释放内存排序效果，读取时具有 volatile 内存排序效果。

变量句柄的 JDK 增强提案（JEP）[^2] 的目标是提供可预测的性能（因为它不涉及装箱或参数打包），等效于 `sun.misc.Unsafe` 提供的性能，同时保证安全性（不会因访问或更新导致损坏状态）、可用性（优于 `sun.misc.Unsafe`）以及与 `getfield`、`putfield` 和非更新 final 字段类似的完整性。

[^2]: JEP 193: Variable Handles. https://openjdk.org/jeps/193

让我们探索一个演示如何为静态字段创建 VarHandle 实例的示例。注意，我们将遵循"Using JDK 9 Memory Order Modes"[^3] 中的约定；也就是说，VarHandle 将被声明为 `static final` 字段并在静态块中初始化。此外，VarHandle 字段名将使用大写。

[^3]: Doug Lea. "Using JDK 9 Memory Order Modes." https://gee.cs.oswego.edu/dl/html/j9mm.html

```java
// 声明和初始化示例
class SafePin {
    int pin;
}
class ModifySafePin {
    // 为"pin"字段声明一个 static final 的 VarHandle
    private static final VarHandle VH_PIN;
    static {
        try {
            // 通过查找 SafePin 类的"pin"字段来初始化 VarHandle
            VH_PIN = MethodHandles.lookup().findVarHandle(SafePin.class, "pin", int.class);
        } catch (Exception e) {
            // 如果 VarHandle 初始化失败，抛出错误
            throw new Error(e);
        }
    }
}
```

在这个示例中，我们成功创建了一个用于直接访问 `pin` 字段的 VarHandle。这个 VarHandle 使我们能够对其执行按位或数值原子更新。

现在，让我们探索一个演示如何使用 VarHandle 执行原子更新的示例：

```java
// 原子更新示例
class ModifySafePin {
    private static final VarHandle VH_PIN = ModifySafePin.getVarHandle();
    private static VarHandle getVarHandle() {
        try {
            // 查找并返回 SafePin 类的"pin"字段的 VarHandle
            return MethodHandles.lookup().findVarHandle(SafePin.class, "pin", int.class);
        } catch (Exception e) {
            // 如果 VarHandle 初始化失败，抛出错误
            throw new Error(e);
        }
    }
    public static void atomicUpdatePin(SafePin safePin, int newValue) {
        int prevValue;
        do {
            prevValue = (int) VH_PIN.getVolatile(safePin);
        } while (!VH_PIN.compareAndSet(safePin, prevValue, newValue));
    }
}
```

在这个示例中，`atomicUpdatePin` 方法通过使用 VarHandle `VH_PIN` 对 `SafePin` 对象的 `pin` 字段执行原子更新。它使用循环重复获取 `pin` 的当前值，并尝试将其设置为 `newValue`。`compareAndSet` 方法在 `pin` 的当前值等于 `prevValue` 时原子地将 `pin` 的值设置为 `newValue`。如果另一个线程在读操作（`getVolatile`）和比较并设置操作（`compareAndSet`）之间修改了 `pin` 的值，`compareAndSet` 将失败，循环将重复直到更新成功。

这是如何使用 VarHandle 执行原子更新的简单示例。根据您的需求，您可能需要以不同的方式处理异常、考虑同步或使用 VarHandle 提供的其他方法。使用 VarHandle 时应始终保持谨慎，因为不正确的使用可能导致数据竞争和其他并发问题。彻底测试您的代码，并在可能的情况下考虑使用更高级别的并发工具，以确保对并发变量访问的适当管理。

## Java 11 到 Java 17 的类型系统演进

### Switch 表达式

Java 12 引入了对传统 switch 语句的重大增强，即 switch 表达式的概念。此特性在 Java 14 中进一步优化并最终确定。Switch 表达式通过自动推断返回值的类型，简化了处理多个 case 的编码模式。`yield` 关键字（在 Java 13 中引入）用于从 switch 块返回值。

其中一个关键改进是引入了用于 case 标签的箭头语法（`->`），取代了传统的冒号语法（`:``）。这种语法不仅使代码更易读，还消除了对 `break` 语句的需求，减少了穿透（fall-through）的风险。

以下是一个展示如何使用 switch 表达式的示例：

```java
public enum Day {
    MONDAY, TUESDAY, WEDNESDAY, THURSDAY, FRIDAY, SATURDAY, SUNDAY
}
public String getDayName(Day day) {
    return switch (day) {
        case MONDAY -> "Monday";
        case TUESDAY -> "Tuesday";
        case WEDNESDAY, THURSDAY -> {
            String s = day == Day.WEDNESDAY ? "Midweek" : "Almost Weekend";
            yield s; // yield 用于从代码块返回值
        }
        // 其他 case...
        default -> throw new IllegalArgumentException("Invalid day: " + day);
    };
}
```

在这个示例中，switch 表达式用于根据 `day` 变量的值返回星期几的名称。`yield` 关键字用于在 `WEDNESDAY` 和 `THURSDAY` 的情况下从代码块返回值。

Switch 表达式还改进了编译器的穷举检查。因此，编译器可以检测 switch 表达式是否覆盖了所有可能的 case，并在缺失任何 case 时发出警告。此特性在处理枚举值时特别有用。在传统的 switch 语句中，如果引入了新的枚举值，很容易在相应的 switch case 中被忽略，从而导致潜在的错误或意外行为。然而，使用 switch 表达式，编译器会提示您显式处理这些新的 case。这不仅确保了代码的正确性，还通过使后续枚举定义的变化更容易适应来增强了可维护性。

从可维护性的角度来看，switch 表达式可以显著提高代码的可读性。编译器可以尽可能有效地优化 switch 表达式的执行，就像对传统 switch 语句所做的那样。当处理涉及字符串的 case 时，这种优化尤其明显。

在传统的 switch 语句中，处理字符串 case 涉及 Java 编译器的一系列操作，可能包括哈希技术和查找表的使用，作为编译字节码的一部分，以高效地跳转到正确的 case 标签。这个过程可能看起来不那么直接，但编译器有能力针对多种 case 优化这些操作。

Switch 表达式允许更简洁的代码并消除了穿透的可能性，这可以简化编译器在生成高效字节码时的任务。这在多个 case 标签时特别有用，能够以简化的方式处理产生相同结果的 case。这种方法大幅减少了查找正确 case 所需的比较次数，从而在 case 数量较大时显著简化了代码复杂度。

### 密封类

密封类作为预览特性在 JDK 15 中引入，并在 JDK 17 中最终确定。它们为开发人员提供了一种定义受限类层次结构的方式。此特性允许更好地控制类继承，从而简化代码维护和理解。

以下是一个使用各种类型的宠物来说明密封类概念的示例：

```java
sealed abstract class Pet permits Mammal, Reptile {}
sealed abstract class Mammal extends Pet permits Cat, Dog, PygmyPossum {
    abstract boolean isAdult();
}
final class Cat extends Mammal {
    boolean isAdult() {
        return true;
    }
    // Cat 特有的属性和方法
}
// Dog 和 PygmyPossum 的类似实现
sealed abstract class Reptile extends Pet permits Snake, BeardedDragon {
    abstract boolean isHarmless();
}
final class Snake extends Reptile {
    boolean isHarmless() {
        return true;
    }
    // Snake 特有的属性和方法
}
// BeardedDragon 的类似实现
```

在这个示例中，我们有一个密封类 `Pet`，它允许两个子类：`Mammal` 和 `Reptile`。这两个子类也是密封的：`Mammal` 允许 `Cat`、`Dog` 和 `PygmyPossum`，而 `Reptile` 允许 `Snake` 和 `BeardedDragon`。这些类中的每一个都有一个 `isAdult` 或 `isHarmless` 方法，分别指示宠物是否成年或无害。通过这样组织类，我们建立了一个清晰且逻辑清晰的层次结构，代表了宠物的不同类别。

这种结构良好的层次结构展示了 Java 中密封类的强大功能和灵活性，使开发人员能够定义受限且逻辑有序的类层次结构。JVM 完全支持密封类，并可以在运行时级别强制执行开发人员定义的类层次结构，从而产生健壮且无错误的代码。

### 记录类

Java 16 以预览特性引入记录类（records）；它们在 Java 17 中成为标准特性。记录类提供了一种紧凑的语法来声明主要用于封装数据的类。它们将数据表示为一组属性或字段，并自动生成相关方法，如访问器和构造函数。默认情况下，记录类是不可变的，这意味着它们的状态在创建后不能更改。

让我们看一个 `Pet` 记录类的示例：

```java
List<Pet> pets = List.of(
    new Pet("Ruby", 2, "Great Pyrenees and Red Heeler Mix", true),
    new Pet("Bash", 1, "Maltese Mix", false),
    new Pet("Perl", 10, "Black Lab Mix", true)
);
List<Pet> adultPets = pets.stream()
    .filter(Pet::isAdult)
    .collect(Collectors.toList());
adultPets.forEach(pet -> System.out.println(pet.name() + " is an adult " + pet.breed()));
```

在这段代码中，我们创建了一个 `Pet` 记录类的列表，然后使用流过滤出成年的宠物。`filter` 方法使用 `Pet::isAdult` 方法引用来过滤流。然后 `collect` 方法将流中剩余的元素收集到一个新的列表中。最后，我们使用 `forEach` 循环打印出成年宠物的名字和品种。

将记录类融入代码中可以增强其清晰度和可读性。通过将类的组件定义为记录类定义的一部分，可以避免为构造函数、访问器方法以及 `equals` 和 `hashCode` 实现编写样板代码。此外，由于记录类默认是不可变的，它们可以在线程之间安全共享而无需同步，这可以进一步提高多线程环境中的性能。

## 超越 Java 17：Project Valhalla

Project Valhalla 是对 Java 类型系统的一项备受期待的增强。它旨在彻底改变我们对 Java 对象模型和泛型的理解与使用方式。主要目标是引入内联类（也称为值类或值类型）和用户定义的基本类型。该项目还旨在使泛型更加通用以支持这些新类型。这些更改预计将带来更好的性能特性，特别是对于小型不可变对象和泛型 API。为了充分理解这些变化的潜力，我们需要更仔细地审视当前 Java 类型系统的性能影响。

### 当前类型系统的性能影响

Java 的类型系统区分了基本数据类型和引用类型（对象）。基本数据类型不具有标识（identity）；它们代表纯粹的数据值。JVM 仅将标识分配给聚合对象，例如类和数组，这样每个实例都是不同的，并且可以由 JVM 独立跟踪。

这种区别具有显著的性能影响。标识允许我们改变对象的状态，但这需要付出代价。在考虑对象的状态时，我们需要考虑对象头的大小以及指向该对象的指针的局部性影响。即使对于不可变对象，我们仍然需要考虑其标识，并为 `System.identityHashCode` 等操作提供支持，因为 JVM 需要为可能与对象相关的同步做好准备。

为了更好理解这一点，让我们可视化一个 Java 对象（图 2.2）。它由一个头部和一个字段体组成，对于数组对象，则是一个数组元素体。对象头包括一个标记字（mark word）和一个 klass 指针，该指针指向类的元数据（图 2.3）。对于数组，头中还包含一个长度字。

图 2.2 Java 对象

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph JavaObject["Java 对象"]
        Header["对象头（Object Header）"]
        Body["体（Body）"]
        BodyDetails["字段（Fields）<br/>或<br/>数组元素（Array Elements）"]
    end
    Header --> Body
    Body --> BodyDetails
```

> ▲ 上图根据原文 Figure 2.2 标题和上下文推测绘制，原文为英文截图。

图 2.3 Java 对象的头部

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph ObjectHeader["Java 对象头"]
        MW["标记字（Mark Word）<br/>（同步、GC、标识哈希）"]
        KP["Klass 指针<br/>（指向类的元数据）"]
    end
    KP --> Metadata["类元数据<br/>（方法、字段、超类）"]
```

> ▲ 上图根据原文 Figure 2.3 标题和上下文推测绘制，原文为英文截图。

> [!NOTE] 如果启用了 `-XX:+UseCompressedOops`，klass 指针将被压缩。

### 使用 Java 对象布局（JOL）分析对象内存布局

Java 对象布局（JOL）[^4] 是理解对象内存分配的强大工具。它清晰地分解了与每个对象相关的开销，包括对象头和字段。以下是使用 JOL 分析 8 字节数组布局的方法：

[^4]: OpenJDK. "Code Tools: jol." https://openjdk.org/projects/code-tools/jol/

```java
import org.openjdk.jol.info.ClassLayout;
import org.openjdk.jol.vm.VM;
import static java.lang.System.out;

public class ArrayLayout {
    public static void main(String[] args) throws Exception {
        out.println(VM.current().details());
        byte[] ba = new byte[8];
        out.println(ClassLayout.parseInstance(ba).toPrintable());
    }
}
```

有关如何打印内部详细信息的更多信息，请参考以下两个 jol-core 文件[^5]：

[^5]: Maven Repository. "Java Object Layout: Core." https://mvnrepository.com/artifact/org.openjdk.jol/jol-core

- `org/openjdk/jol/info/ClassLayout.java`
- `org/openjdk/jol/info/ClassData.java`

为简化起见，让我们在启用了 `-XX:+UseCompressedOops` 的 64 位硬件、64 位操作系统和 64 位 Java VM 上运行此代码。（自 Java 6 Update 23 起，此选项默认启用。如果您不确定默认启用了哪些选项，请使用 `-XX:+PrintFlagsFinal` 选项检查。）以下是 JOL 的输出：

```
# Running 64-bit HotSpot VM.
# Using compressed oop with 3-bit shift.
# Using compressed klass with 3-bit shift.
# WARNING | Compressed references base/shifts are guessed by the experiment!
# WARNING | Therefore, computed addresses are just guesses, and ARE NOT RELIABLE.
# WARNING | Make sure to attach Serviceability Agent to get the reliable addresses.
# Objects are 8 bytes aligned.
# Field sizes by type: 4, 1, 1, 2, 2, 4, 4, 8, 8 [bytes]
# Array element sizes: 4, 1, 1, 2, 2, 4, 4, 8, 8 [bytes]
[B object internals:
OFFSET SIZE TYPE DESCRIPTION         VALUE
0     4    (object header)          01 00 00 00 (00000001 ...) (1)
4     4    (object header)          00 00 00 00 (00000000 ...) (0)
8     4    (object header)          48 68 00 00 (01001000 ...) (26696)
12    4    (object header)          08 00 00 00 (00001000 ...) (8)
16    8    byte [B.<elements>       N/A
Instance size: 24 bytes
Space losses: 0 bytes internal + 0 bytes external = 0 bytes total
```

分解输出，我们可以看到几个部分：JVM 配置、字节数组内部结构、标记字、klass、数组长度、数组元素以及可能的对齐填充。

现在让我们逐部分解析输出。

**第1部分：前两行**

```
# Running 64-bit HotSpot VM.
# Using compressed oop with 3-bit shift.
# Using compressed klass with 3-bit shift.
```

这些行确认我们运行在启用了压缩普通对象指针（oops）的 64 位 Java VM 上，并且 klass 也被压缩。Klass 指针是 JVM 的关键组件，因为它访问对象类的元数据，例如其方法、字段和超类。此元数据对于许多操作（如方法调用和字段访问）是必需的。压缩 oops[^6] 和 klass 指针用于减少 64 位 JVM 上的内存使用。它们的使用可以显著提高具有大量对象或类的应用程序的性能。

[^6]: https://wiki.openjdk.org/display/HotSpot/CompressedOops

第2部分：字节数组内部结构

```
[B object internals:
OFFSET SIZE TYPE DESCRIPTION         VALUE
0     4    (object header)          01 00 00 00 (00000001 ...) (1)
4     4    (object header)          00 00 00 00 (00000000 ...) (0)
```

输出还显示了字节数组的内部结构。参照图 2.3（展示 Java 对象头的图），我们可以看出标题后的两行代表了标记字。标记字被 JVM 用于对象同步和垃圾回收。

**第3部分：klass**

```
OFFSET SIZE TYPE DESCRIPTION         VALUE
8     4    (object header)          48 68 00 00 (01001000 ...) (26696)
```

klass 部分只显示 4 个字节，因为当启用压缩 oops 时，压缩 klass 也会自动启用。您可以通过使用 `-XX:-UseCompressedClassPointers` 选项来尝试禁用压缩 klass。

**第4部分：数组长度**

```
OFFSET SIZE TYPE DESCRIPTION         VALUE
12    4    (object header)          08 00 00 00 (00001000 ...) (8)
```

数组长度部分显示值为 8，表明这是一个 8 字节数组。该值是头部的数组长度字段。

**第5部分：数组元素**

```
OFFSET SIZE TYPE DESCRIPTION         VALUE
16    8    byte [B.<elements>       N/A
```

数组元素部分显示了体/字段 `array.elements`。由于这是一个 8 字节数组，在清晰的输出中大小为 8 字节。数组元素存储在连续的内存块中，这可以提高缓存局部性和性能。

理解数组对象的组成使我们能够体会到所涉及的开销。对于大小为 1 到 8 字节的数组，我们需要 24 字节（所需的填充范围可以从 0 到 7 字节，具体取决于元素）：

```
Instance size: 24 bytes
Space losses: 0 bytes internal + 0 bytes external = 0 bytes total
```

实例大小和空间损失是为了更好地理解对象的内存使用情况而计算的。

现在，让我们检查一个更复杂的示例：一个 `MorningPeople` 类的数组。首先，我们将考虑该类的可变版本：

```java
public class MorningPeopleArray {
    public static void main(String[] args) throws Exception {
        out.println(VM.current().details());
        // 创建一个 MorningPeople 对象的数组
        MorningPeople[] mornpplarray = new MorningPeople[8];
        // 打印 MorningPeople 类的布局
        out.println(ClassLayout.parseClass(MorningPeople.class).toPrintable());
        // 打印 mornpplarray 实例的布局
        out.println(ClassLayout.parseInstance(mornpplarray).toPrintable());
    }
}
class MorningPeople {
    String name;
    Boolean type;
    public MorningPeople(String name, Boolean type) {
        this.name = name;
        this.type = type;
    }
}
```

输出将如下所示：

```
# Running 64-bit HotSpot VM.
# Using compressed oop with 3-bit shift.
# Using compressed klass with 3-bit shift.
# WARNING | Compressed references base/shifts are guessed by the experiment!
# WARNING | Therefore, computed addresses are just guesses, and ARE NOT RELIABLE.
# WARNING | Make sure to attach Serviceability Agent to get the reliable addresses.
# Objects are 8 bytes aligned.
# Field sizes by type: 4, 1, 1, 2, 2, 4, 4, 8, 8 [bytes]
# Array element sizes: 4, 1, 1, 2, 2, 4, 4, 8, 8 [bytes]
MorningPeople object internals:
OFFSET  SIZE  TYPE                DESCRIPTION               VALUE
0       12    (object header)                              N/A
12      4     java.lang.String    MorningPeople.name        N/A
16      4     java.lang.Boolean   MorningPeople.type        N/A
20      4     (loss due to the next object alignment)
Instance size: 24 bytes
Space losses: 0 bytes internal + 4 bytes external = 4 bytes total
[LMorningPeople; object internals:
OFFSET  SIZE  TYPE                DESCRIPTION               VALUE
0       4     (object header)                              (1)
4       4     (object header)                              (0)
8       4     (object header)                              (13389376)
12      4     (object header)                              (8)
16      32    MorningPeople       MorningPeople;.<elements> N/A
Instance size: 48 bytes
Space losses: 0 bytes internal + 0 bytes external = 0 bytes total
```

### 小型不可变对象的低效问题

考虑不可变的 `MorningPeople` 类：

```java
// 通过声明为 final 来使其不可变
final class MorningPeople {
    private final String name;
    private final Boolean type;
    public MorningPeople(String name, Boolean type) {
        this.name = name;
        this.type = type;
    }
    // name 和 type 的 Getter 方法
    public String getName() {
        return name;
    }
    public Boolean getType() {
        return type;
    }
}
```

在这个版本的 `MorningPeople` 类中，`name` 和 `type` 字段是 `private` 和 `final` 的，意味着一旦在构造函数中初始化就不能再修改。该类也被声明为 `final`，因此不能有子类。没有 setter 方法，因此 `MorningPeople` 对象的状态在创建后不能更改。这使得 `MorningPeople` 类成为不可变的。

如果我们编译并通过 JOL 运行这段代码，内部结构仍将与我们之前看到的可变版本相同。这个结果突出了一个重要观点：当前的 Java 类型系统对于某些类型的数据是低效的。这种低效在处理大量小型不可变数据对象时最为明显。对于这种情况，内存开销变得显著，引用局部性问题也随之而来。每个 `MorningPeople` 对象在内存中都是一个独立的实体，即使后者是不可变的。对这些对象的引用分散在堆中。这种分散的布局反过来会由于硬件缓存利用率低下而对 Java 程序的性能产生不利影响。

### 值类的出现：内存管理的影响

Project Valhalla 计划引入的值类将改变 JVM 处理内存管理的方式。通过在某些情况下减少对对象标识的需求，这些类有望减轻垃圾回收器的工作负载，从而减少暂停次数并提高 GC 周期效率。此更改还旨在通过利用值类型的紧凑布局来优化存储和检索操作，特别是对于数组。然而，集成这些新类的路径面临挑战，特别是在管理值类型和引用类型共存方面。JVM 必须调整其 GC 策略并优化缓存使用，以有效处理这种新的混合模型。

值类代表了与传统类结构的根本性转变。它们缺乏标识，因此在传统意义上与对象不同。它们被提议为不可变的，这意味着它们不能在创建后被同步或修改——这些属性对于维护状态一致性至关重要。在当前 Java 类型系统中，要创建一个不可变类，如 `MorningPeople` 示例中所示，通常需要将类声明为 `final`（防止扩展），将所有字段设为 `private`（禁止直接访问），省略 setter 方法，将所有可变字段设为 `final`（只允许一次性赋值），通过构造函数初始化所有字段，并确保对任何可变组件的独占访问。

值类设想了一个简化的过程，并通过消除对象头的需求来承诺更节省内存的存储方法，从而实现类似基本类型的内联存储。这带来了几个关键好处：

- **减少内存占用**：内联存储显著减少了所需的内存占用。
- **改善引用局部性**：内联存储确保值类的所有字段在内存中彼此靠近。这种改善的引用局部性可以通过优化 CPU 缓存使用来显著增强程序的性能。
- **多用途的字段类型**：值类预计支持任何类型的字段，包括基本类型、引用类型和嵌套的值类。这种拥有用户定义基本类型的灵活性允许编写更具表现力和高效的代码。

### 用基本类型支持重新定义泛型

回顾我们在第1章中对泛型的讨论，我们使用 `String` 和 `Boolean` 分别作为 `K` 和 `V` 的类型参数检查了 `FreshmenAdmissions<K, V>` 泛型类型。然而，在当前 Java 中，泛型仅限于引用类型。如果需要基本类型，则通过自动装箱与它们的包装类一起使用，如第1章中的代码片段所示：

```java
applicationStatus.admissionInformation("Monica", true);
```

在 Project Valhalla 下，Java 类型系统的演进旨在包括对基本类型的泛型支持，并最终将此支持扩展到值类型。考虑在这个新上下文中 `FreshmenAdmissions` 类的潜在定义：

```java
public class FreshmenAdmissions<K, any V> {
    K key;
    V boolornumvalue;
    public void admissionInformation(K name, V value) {
        key = name;
        boolornumvalue = value;
    }
}
```

在这里，`any` 关键字引入了一个重大转变，允许泛型直接接受基本类型而无需装箱。例如，在修改后的 `FreshmenAdmissions<K, any V>` 类中，`V` 现在可以直接是基本类型[^7]。为了演示这一增强，考虑使用基本类型 `boolean` 而不是包装类 `Boolean` 的 `TestGenerics` 类：

[^7]: Nicolai Parlog. "Java's Evolution into 2022: The State of the Four Big Initiatives." Java Magazine, February 18, 2022. https://blogs.oracle.com/javamagazine/post/java-jdk-18-evolution-valhalla-panama-loom-amber

```java
public class TestGenerics {
    public static void main(String[] args) {
        FreshmenAdmissions<String, boolean> applicationStatus = new FreshmenAdmissions<>();
        applicationStatus.admissionInformation("Monica", true);
    }
}
```

这个示例说明了在泛型中直接使用基本类型可以如何简化代码并提高性能，这是 Project Valhalla 在 Java 类型系统方面取得进展的关键目标。

### 探索 Project Valhalla 的当前状态

#### 类和类型

Project Valhalla 为 Java 类层次结构引入了几个新颖的概念，例如内联（值）类、基本类（primitive classes）和增强的泛型。值类有一个独特的特性：当使用 `==` 运算符比较值类的两个实例时，它检查的是内容相等性而不是实例标识（因为值类没有标识）。此外，值类上不能进行同步。JVM 可以利用这些特性来避免不必要的堆分配，从而节省内存。

基本类是值类的一种特殊类型。它们不是引用类型，这意味着它们不能为 `null`。相反，如果未为其赋值，它们的值将默认为零。基本类直接存储在内存中，而不需要单独的堆分配。因此，基本类的数组不需要为每个元素指向堆的不同部分，这使程序运行得更快且更高效。必要时，JVM 可以将基本类"装箱"为值类，反之亦然[^8]。

[^8]: JEP 401: Value Classes and Objects (Preview). https://openjdk.org/jeps/401

Project Valhalla 还为 JVM 中的八种基本类型引入了基本类：`byte`、`char`、`short`、`int`、`long`、`boolean`、`float` 和 `double`。这使得类型系统更加优雅和易于理解，因为不再需要将这些类型与其他类型区别对待。为这些基本类型引入基本类是 Project Valhalla 优化 Java 性能和内存管理工作的关键方面，使该语言在广泛的应用程序中更加高效。

Project Valhalla 正在努力改进泛型，使其与值类更好地协作。目标是帮助泛型 API 在与值类一起使用时具有更好的性能。

#### 内存访问性能和效率

Project Valhalla 的主要目标之一是提高内存访问性能和效率。通过允许值类和基本类直接存储在内存中，并通过改进泛型使其与这些类型更好地协作，Project Valhalla 旨在减少内存使用并提高 Java 应用程序的性能。这对于列表或数组尤其有益，它们可以直接将值存储在连续的内存块中，而不需要单独的堆指针。

> [!NOTE] 要了解最新的进展并跟踪 Project Valhalla 的持续进度，您有几个资源可用。OpenJDK 的 Project Valhalla 邮件列表[^9]是一个很好的起点。此外，您可以导出 GitHub 仓库[^10]以深入了解并访问源代码。要获得实践经验，最新的早期访问可下载二进制文件[^11]提供了一种实践 OpenJDK 原型的方式，使您能够探索许多这些新特性。
> 
> [^9]: https://mail.openjdk.org/mailman/listinfo/valhalla-dev
> [^10]: https://github.com/openjdk/valhalla/tree/lworld
> [^11]: https://jdk.java.net/valhalla/

#### 早期访问版本：推进 Project Valhalla 的概念

Project Valhalla JEP 401 的早期访问版本[^12]标志着实现该项目雄心勃勃目标的重要一步。虽然前面的部分讨论了值类的理论框架，但早期访问（EA）版本通过具体实现和功能具体化了这些概念。主要亮点包括：

[^12]: https://openjdk.org/jeps/401

- **值对象的实现**：根据 Java 语言规范中关于值对象[^13]的定义，该版本在 Java 中引入了值对象，强调其无标识行为以及在局部变量或方法参数中具有内联、无分配编码的能力。
- **增强和实验性特性**：EA 版本试验了扁平化字段和数组等特性，开发人员可以使用 `.ref` 后缀来引用基本类的相应引用类型。这种方法旨在提供无 null 的基本值类型，可能改变 Java 的内存管理和数据表示方式。
- **用于实验的命令行选项**：开发人员可以使用 `-XDenablePrimitiveClasses` 和 `-XX:+EnablePrimitiveClasses` 等选项来解锁基本类的实验性支持，而其他选项如 `-XX:InlineFieldMaxFlatSize=n` 和 `-XX:FlatArrayElementMaxSize=n` 允许开发人员设置扁平化字段和数组组件的限制。
- **HotSpot 优化**：HotSpot 的 C2 编译器中的显著优化专门针对值对象的高效处理，旨在减少堆分配的需求。

[^13]: https://cr.openjdk.org/~dlsmith/jep8277163/jep8277163-20220830/specs/value-objects-jls.html#jls-8.1.1.5

通过这些增强，Project Valhalla 走出了理论领域，进入了更加具体的形式，展示了其特性的实际意义和潜力。随着开发人员探索这些特性，需要注意兼容性问题。将标识类重构为值类可能会影响现有代码。此外，值类现在可以声明为记录类并实现序列化，扩展了其功能。核心反射也已更新以支持这些新的修饰符。最后，开发人员必须理解，此 EA 版本中由 `javac` 生成的值类文件是专门为这个版本定制的。它们可能与其他 JVM 或第三方工具不兼容，这表明这些特性仍处于实验阶段。

### 使用场景：将理论付诸实践

在高性能计算和数据处理应用程序中，值类可以提供实质性好处。例如，处理大量不可变对象的金融模拟可以利用值类的内存效率和速度进行更高效的处理[^14]。增强的泛型使 API 设计者能够创建更通用但又更简单的 API，从而促进更广泛的应用和更容易的维护。

[^14]: https://openjdk.java.net/projects/valhalla/

并发应用将从值类固有的线程安全性中显著受益。值类的不可变性与线程安全相一致，减少了多线程环境中与同步相关的复杂性。

### 与其他语言的比较

Java 即将推出的值类（Project Valhalla 的一部分）旨在像 C# 的值类型一样优化内存使用和性能。然而，Java 的值类预计将为方法和接口提供更强的功能，与 C# 使用结构体（structs）的更传统方法不同。虽然 C# 的结构体提供了高效的内存管理，但当作为引用类型使用时，它们面临着与装箱相关的性能成本。Java 的方法专注于避免此类开销并提高运行时效率，特别是在集合和数组中[^15]。

[^15]: https://docs.microsoft.com/en-us/dotnet/csharp/

Kotlin 的数据类提供了类似于 Java 记录类的功能便利性，自动实现了 `equals()` 和 `hashCode()` 等常用方法，但它们并非专门为内存优化而设计。相反，Kotlin 的内联类是优化内存的选择。内联类通过在编译时将值直接嵌入代码中来避免开销，这与 Java 在 Project Valhalla 中提出的值类旨在减少运行时成本的目标相似[^16]。

[^16]: https://kotlinlang.org/docs/reference/data-classes.html

Scala 的 case 类在表示不可变数据结构方面非常高效，促进了函数式编程实践。它们固有地提供了模式匹配、`equals()`、`hashCode()` 和 `copy()` 方法。然而，与 Java 预期的值类不同，Scala 的 case 类并不专门针对内存优化或内联存储。它们的优势在于促进不可变的、对模式友好的数据建模，而不是像值类型那样进行底层内存管理或性能优化[^17]。

[^17]: https://docs.scala-lang.org/tour/case-classes.html

## 结论

在本章中，我们探讨了 Java 类型系统取得的重大进展，直至 Project Valhalla 现在提供的增强。从基本类型和引用类型的基础使用，到值类型和增强泛型的雄心勃勃的引入，Java 的演进反映了对效率和性能的持续追求。

特别是 Project Valhalla，标志着这一旅程中的一个显著时刻，提出了有望进一步完善 Java 能力的概念。这些变化对新老 Java 开发人员都至关重要，提供了更高效和有效编码的工具。展望未来，Project Valhalla 为 Java 在编程世界中的持续相关性奠定了基础——它代表了在保持语言核心优势的同时进行现代化的承诺。
