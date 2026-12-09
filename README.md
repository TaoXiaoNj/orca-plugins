# orca-plugins

Orca 插件集合（单仓库，多插件）。

## 插件

| 插件 | 说明 |
| --- | --- |
| [`api-usage-panel`](plugins/api-usage-panel) | 按 Orca workspace 聚合本机 magpie 大模型调用：TTFT / 输出速率 / 耗时分布与限流归因。 |

## 安装

从本仓库子目录安装单个插件：

```sh
orca plugin install https://github.com/Tao-Xiao-NJ/orca-plugins/tree/main/plugins/api-usage-panel
```

或在 Orca 插件市场里搜索插件名。

## 目录结构

```
plugins/
  api-usage-panel/   # 每个插件一个子目录，各含自己的 orca-plugin.json
```

## 许可

各插件自带 LICENSE，默认为 MIT。
