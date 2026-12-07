/**
 * Judge / Classifier Model REST 路由
 *
 *   GET  /api/judge/models   — 列出已注册的 judge/classifier 模型
 *   GET  /api/judge/config   — 读取默认 judge 模型配置
 *   PUT  /api/judge/config   — 保存默认 judge 模型配置
 *   POST /api/judge/classify — 调用 judge 模型进行结构化分类打分
 *   GET  /api/judge/logs     — 查询最近的 judge 调用日志
 */
import { Hono } from "hono";
import { safeJson } from "../hono-helpers.ts";
import { denyWithoutScope } from "../http/capability-guard.ts";
import { recordSecurityAuditEvent } from "../http/security-audit.ts";
import type { JudgeClassifyRequest, JudgeClassifyResult } from "../../core/judge-client.ts";

function statusForJudgeError(code: string): number {
  switch (code) {
    case "INVALID_INPUT":
      return 400;
    case "NO_JUDGE_MODEL":
    case "MODEL_NOT_FOUND":
      return 404;
    case "TIMEOUT":
      return 504;
    case "PARSE_ERROR":
    case "PROVIDER_ERROR":
    default:
      return 502;
  }
}

interface JudgeRouteEngine {
  judgeClient?: {
    listModels?: (filter?: { provider?: string }) => Array<{ provider: string; id: string }>;
    classify?: (body: JudgeClassifyRequest) => Promise<JudgeClassifyResult>;
    logStore?: { list?: (limit: number) => unknown[] };
  };
  getJudgeConfig?: () => { defaultModel?: { provider: string; id: string } };
  setJudgeConfig?: (config: { defaultModel?: { provider: string; id: string } | null }) => {
    defaultModel?: { provider: string; id: string };
  };
}

export function createJudgeRoute(engine: JudgeRouteEngine) {
  const route = new Hono();

  route.get("/judge/models", (c) => {
    const provider = c.req.query("provider") || undefined;
    const models = engine.judgeClient?.listModels?.({ provider }) || [];
    const config = engine.getJudgeConfig?.() || {};
    return c.json({
      models,
      count: models.length,
      defaultModel: config.defaultModel || null,
    });
  });

  route.get("/judge/config", (c) => {
    const config = engine.getJudgeConfig?.() || {};
    return c.json({ config });
  });

  route.put("/judge/config", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    if (!engine.setJudgeConfig) {
      return c.json({ error: "preferences manager unavailable" }, 503);
    }
    try {
      const body = await safeJson(c);
      const values = body?.values && typeof body.values === "object" && !Array.isArray(body.values)
        ? body.values
        : body;
      const defaultModel = values?.defaultModel ?? null;
      if (defaultModel !== null) {
        if (typeof defaultModel !== "object" || Array.isArray(defaultModel)) {
          return c.json({ error: "defaultModel must be an object or null" }, 400);
        }
        const provider = typeof defaultModel.provider === "string" ? defaultModel.provider.trim() : "";
        const id = typeof defaultModel.id === "string" ? defaultModel.id.trim() : "";
        if (!provider || !id) {
          return c.json({ error: "defaultModel requires provider and id" }, 400);
        }
        const registered = engine.judgeClient?.listModels?.() || [];
        if (
          !registered.some((m) => m.provider === provider && m.id === id)
        ) {
          return c.json({ error: `Judge model not found: ${provider}/${id}` }, 400);
        }
      }
      const config = engine.setJudgeConfig({ defaultModel });
      recordSecurityAuditEvent(c, engine, {
        action: "settings.judge.update",
        target: "judge",
        metadata: { hasDefaultModel: Boolean(config.defaultModel) },
      });
      return c.json({ ok: true, config });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.post("/judge/classify", async (c) => {
    const body = await safeJson(c);
    if (!engine.judgeClient?.classify) {
      return c.json(
        { ok: false, code: "NO_JUDGE_MODEL", error: "Judge client is not initialized.", durationMs: 0 },
        503,
      );
    }
    const result = await engine.judgeClient.classify((body || {}) as JudgeClassifyRequest);
    if (result.ok) {
      return c.json(result, 200);
    }
    const code = "code" in result ? result.code : "";
    return c.json(result, statusForJudgeError(code) as 400 | 404 | 502 | 504);
  });

  route.get("/judge/logs", (c) => {
    const limit = Number(c.req.query("limit")) || 50;
    const logs = engine.judgeClient?.logStore?.list?.(limit) || [];
    return c.json({ logs, count: logs.length });
  });

  return route;
}
