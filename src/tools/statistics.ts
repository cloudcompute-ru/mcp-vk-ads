import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { VkAdsClient } from "../client.js";
import { compact, csv, fail, isoDate, ok, READ_ONLY } from "./util.js";

const ENTITIES = ["ad_plans", "ad_groups", "banners"] as const;
const PERIODS = ["summary", "day"] as const;

export function registerStatisticsTools(server: McpServer, client: VkAdsClient): void {
  server.registerTool(
    "get_statistics",
    {
      title: "Статистика",
      annotations: READ_ONLY,
      description:
        "Возвращает статистику по кампаниям (ad_plans), группам объявлений (ad_groups) или объявлениям (banners). По умолчанию группировка `summary` — одна сводная строка (`items[].total`) на объект: с dateFrom/dateTo — за этот период, без дат — за всё время. " +
        "`day` нужна ТОЛЬКО для динамики и вопросов про тренд: добавляет к каждому объекту `rows` по дням, даты обязательны. Недель и месяцев API не отдаёт — их собирают из `day`. " +
        "Сортировка (sortBy, например base.spent, и order) и пагинация (limit/offset) доступны только в `summary` с датами. В v2 autoPaginate делает один запрос и не гарантирует охват всего кабинета. " +
        "`total` не является подтверждённым итогом кабинета: для v3 трактуйте его только как итог страницы. При autoPaginate v3 верхний total удаляется. `_report` описывает период, атрибуцию и область итога. " +
        "Метрики и денежные строки возвращаются без пересчёта; валюту проверяйте через get_balance, не предполагайте RUB. Отсутствующие метрики, объекты и дни неизвестны, а не равны нулю. VK-конверсии не означают первые оплаченные аренды.",
      inputSchema: {
        entity: z.enum(ENTITIES).optional().describe("Тип объектов для отчёта. По умолчанию banners."),
        period: z
          .enum(PERIODS)
          .optional()
          .describe("Группировка: summary (итог по объекту, по умолчанию) либо day для динамики по дням."),
        ids: z
          .array(z.number().int().positive().safe()).min(1).max(200)
          .optional()
          .describe("Ограничить отчёт этими id объектов (выбранного entity)."),
        dateFrom: isoDate().optional().describe("Дата начала, YYYY-MM-DD (обязательна для day; для summary без дат — итог за всё время)."),
        dateTo: isoDate().optional().describe("Дата окончания, YYYY-MM-DD (обязательна для day)."),
        metrics: z
          .array(z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/).max(100)).min(1).max(32)
          .optional()
          .describe("Группы метрик в отчёте, например base, events, video. По умолчанию — набор API."),
        attribution: z.enum(["conversion", "impression"]).optional()
          .describe("В v3: conversion (по умолчанию) или impression. В v2 day явно поддерживается только impression; без параметра — настройка API. Без дат атрибуция не поддерживается."),
        sortBy: z
          .string()
          .optional()
          .describe("Поле сортировки на стороне сервера, например base.spent / base.clicks / base.shows (топ-N по метрике)."),
        order: z.enum(["asc", "desc"]).optional().describe("Направление сортировки для sortBy. По умолчанию desc."),
        limit: z.number().int().min(1).max(250).optional().describe("Сколько объектов на страницу (не больше 250)."),
        offset: z.number().int().min(0).optional().describe("Смещение постраничной выдачи (сколько объектов пропустить)."),
        autoPaginate: z.boolean().optional().describe("Пройти страницы v3 от offset, до 1000 объектов; проверяйте _truncated. В v2 — один запрос."),
      },
    },
    async ({ entity, period, ids, dateFrom, dateTo, metrics, attribution, sortBy, order, limit, offset, autoPaginate }) => {
      try {
        const ent = entity ?? "banners";
        const grp = period ?? "summary";
        if (Boolean(dateFrom) !== Boolean(dateTo) || (grp === "day" && !dateFrom)) {
          return fail(`Для группировки "${grp}" нужны и dateFrom, и dateTo (YYYY-MM-DD).`);
        }
        if (dateFrom && dateTo && (dateFrom > dateTo ||
            ![dateFrom, dateTo].every(date => {
              const parsed = new Date(`${date}T00:00:00Z`);
              return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
            }))) {
          return fail("Нужен существующий диапазон дат: dateFrom <= dateTo.");
        }
        // Preserve the fork's routing; docs distinguish v3 dated aggregates from
        // v2 daily rows / lifetime totals. See docs/API-CONTRACT.md for evidence gaps.
        const paged = grp === "summary" && Boolean(dateFrom);
        if (attribution && (!dateFrom || (!paged && attribution !== "impression"))) {
          return fail("attribution поддерживается в summary с датами; в day допустим только impression. Без дат параметр игнорируется API и запрещён инструментом.");
        }
        if (!paged && metrics?.some(metric => metric.includes("."))) {
          return fail("v2 принимает группы metrics (например base), а не отдельные поля base.spent.");
        }
        if (order && !sortBy) return fail("order требует sortBy.");
        if (!paged && (sortBy || order || limit !== undefined || offset !== undefined)) {
          return fail(
            "sortBy/order/limit/offset работают только в группировке summary с dateFrom/dateTo — " +
              "VK игнорирует их без периода и в day. Передайте период или уберите эти параметры.",
          );
        }
        const path = paged
          ? `v3/statistics/${ent}/day.json`
          : `v2/statistics/${ent}/${grp}.json`;
        const query = compact({
          id: csv(ids),
          date_from: dateFrom,
          date_to: dateTo,
          [paged ? "fields" : "metrics"]: csv(metrics),
          attribution: paged ? (attribution ?? "conversion") : attribution,
          sort_by: sortBy,
          d: sortBy ? (order ?? "desc") : undefined,
          limit,
          offset,
        });
        // v2 has no pagination. Do not infer account-wide completeness from that.
        const pageAll = autoPaginate && paged;
        const result = pageAll ? await client.getAll(path, query) : await client.get(path, query);
        if (!result || typeof result !== "object" || !Array.isArray((result as { items?: unknown }).items)) {
          return fail("Некорректный ответ статистики: отсутствует массив items; данные неизвестны, а не равны нулю.");
        }
        const report = { ...result } as Record<string, unknown>;
        // getAll keeps the last page's `total`, which covers that page only — misleading.
        if (pageAll) delete report.total;
        // fail-loud: явный фильтр по ids, но 0 объектов — почти всегда неверный id/период.
        // Пустой ответ провоцирует модель снять фильтр; явная ошибка заставляет его починить.
        const items = (result as { items?: unknown[] } | undefined)?.items;
        if (ids?.length && Array.isArray(items) && items.length === 0) {
          return fail(
            `Статистика вернула 0 объектов по ids [${ids.join(", ")}] (entity ${ent}, группировка ${grp}). ` +
              "Проверить id и диапазон дат — снимать фильтр вслепую не нужно.",
          );
        }
        if (ids?.length && items?.some(item => !item || typeof item !== "object" ||
            !ids.includes((item as { id: number }).id))) {
          return fail("API вернул объекты вне ids или без id. Фильтр не подтверждён; не используйте результат и не расширяйте выборку.");
        }
        report._report = {
          endpoint: path,
          entity: ent,
          period: grp,
          date_from: dateFrom ?? null,
          date_to: dateTo ?? null,
          date_to_inclusive: dateTo ? true : null,
          attribution: paged ? (attribution ?? "conversion") : (attribution ?? (dateFrom ? "api_default" : "not_applicable")),
          total_scope: pageAll ? "omitted_merged_pages" : (paged ? "page_only" : "returned_objects_only"),
          account_total_verified: false,
          start_offset: paged ? (offset ?? 0) : null,
          currency: null,
          currency_source: "get_balance",
          missing_data: "unknown_not_zero",
        };
        return ok(report);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
