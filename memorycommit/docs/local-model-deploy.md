# 本地 Qwen 部署接口（不实际部署）

当前 `JJ_MEMORY_TS_LOCAL_ENDPOINT` 未配置：`health.leakCheckerHealthy=false`。验收修正后 request-side 注入不再被它关闭：owner_dm 仍按 audience 注入（candidate 标 `[unconfirmed]`）；candidate-output 只跑 deterministic 规则并标 degraded。
本地模型只负责可选的候选回复/ Dreaming 检查。`JJ_MEMORY_TS_LOCAL_TIMEOUT_MS` 默认 6000ms。

## 需要的本地 HTTP 约定

`QwenLocalModelClient`（`src/adapters/local-model-client.ts`）要求一个 OpenAI-compatible 本地服务：

- `GET {endpoint}/health` → 任意 2xx 算 healthy。
- `POST {endpoint}/v1/chat/completions`，请求包含 `model`、`temperature:0`、`messages`；
  返回标准 `choices[0].message.content` 字符串。
- leak prompt 要求 content 是 `{"leak": boolean, "reason"?: string}` 的 JSON；
  非法输出最多重试 1 次后该次候选检查标 checkerFailed；仅 restricted audience 且 withheld 时 fail-closed。
- endpoint 末尾斜杠会去掉；单个请求超时默认 6000ms（`DEFAULT_LOCAL_MODEL_TIMEOUT_MS`；`JJ_MEMORY_TS_LOCAL_TIMEOUT_MS` / `LocalModelEndpointOptions.timeoutMs` 可覆盖）。

仓库不下载模型、不启动服务、不依赖任何特定 runner。llama.cpp / vLLM / 其他 OpenAI-compatible 服务
只要实现上面两条 route 即可；注意一些服务的健康路径不是 `/health`，需要在前面加适配或用能提供 `/health` 的网关。

## 部署时只需

1. 起好上述本地服务，确认 `curl http://127.0.0.1:8000/health` 成功。
2. 给 AstrBot 进程设置环境变量（参考 `config/local-model.env.example`），然后**重启 AstrBot**：

   ```powershell
   $env:JJ_MEMORY_TS_LOCAL_ENDPOINT = "http://127.0.0.1:8000"
   $env:JJ_MEMORY_TS_LOCAL_MODEL = "qwen2.5-3b-instruct"
   ```

   直连 bridge CLI 也可用 `node dist/bridge/cli.js --endpoint URL --model NAME`；
   Python 宿主会把整个 env 交给持久 Node 子进程。
3. 在 `memorycommit` 目录跑（不配置时 `local-model:check` 会明确输出 NOT_CONFIGURED 并退出 0）：

   ```powershell
   npm run local-model:check
   npm run local-model:check:smoke   # 可选：再跑一次严格 JSON schema probe
   ```

4. 健康后 `/记忆 自检` 的 `leakCheckerHealthy` 为 true；`health` 还返回
   `leakCheckerConfigured` 区分“没接”与“接了但不健康”。`leakCheckerHealthy` 只影响候选回复检查（模型部分）与 Dreaming 路由；request-side 注入始终按 audience policy，不因本地模型缺失而关闭；只有 restricted audience + withheld 时 checker failure 才 fail-closed。

## 回滚 / 故障

- 去掉 `JJ_MEMORY_TS_LOCAL_ENDPOINT` 并重启：立即恢复无本地模型状态；state 不变。
- endpoint 不可达或输出 schema 非法 → healthy=false → 候选检查 degraded；request-side 注入仍按 audience 运行。仅 restricted audience + withheld 才 fail-closed。
- `leakCheckerConfigured=true` + `leakCheckerHealthy=false` 表示已接接口但服务/模型不健康。
