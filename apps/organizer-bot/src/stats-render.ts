import { config } from "./config.ts";

export type Stats = {
  generated_at: string;
  repositories: { public: number; private: number; archived: number };
  weekly_commits: { week_start: string; count: number }[];
  languages: { name: string; color: string | null; bytes: number }[];
  models?: { name: string; count: number }[];
};

type Theme = { text: string; muted: string; border: string; track: string; bar: string };

type Layout = {
  width: number;
  gap: number;
  padding: number;
  top_height: number;
  radius: number;
  label: number;
  big: number;
  detail: number;
  month: number;

  month_step: number;
  legend: number;
  legend_row: number;
  legend_columns: number;

  top_languages: number;
  bar_gap: number;
};

const themes: Record<string, Theme> = {
  light: { text: "#1f2328", muted: "#59636e", border: "#d1d9e0", track: "#eff2f5", bar: "#1f2328" },
  dark: { text: "#f0f6fc", muted: "#9198a1", border: "#3d444d", track: "#262c36", bar: "#f0f6fc" },
};

const layouts: Record<string, Layout> = {
  wide: {
    width: 900,
    gap: 12,
    padding: 24,
    top_height: 232,
    radius: 12,
    label: 16,
    big: 60,
    detail: 18,
    month: 14,
    month_step: 1,
    legend: 13,
    legend_row: 26,
    legend_columns: 3,
    top_languages: 8,
    bar_gap: 3,
  },
  narrow: {
    width: 360,
    gap: 8,
    padding: 14,
    top_height: 172,
    radius: 10,
    label: 11,
    big: 36,
    detail: 12,
    month: 10,
    month_step: 3,
    legend: 10.5,
    legend_row: 18,
    legend_columns: 2,
    top_languages: 5,
    bar_gap: 1.5,
  },
};

const font = `-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif`;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const model_palettes = {
  anthropic: ["#d97757", "#c4623f", "#e59572", "#b55233", "#ecae93"],
  google: ["#4285f4", "#1a73e8", "#669df6", "#8ab4f8"],
  openai: ["#10a37f", "#0d8a6a", "#34b897", "#66ccb3"],
  other: ["#8b5cf6", "#ec4899", "#f59e0b", "#06b6d4"],
};

const modelFamily = (name: string): keyof typeof model_palettes => {
  const lower = name.toLowerCase();
  if (lower.includes("claude") || lower.includes("anthropic")) {
    return "anthropic";
  }
  if (lower.includes("gemini") || lower.includes("google")) {
    return "google";
  }
  if (lower.includes("gpt") || lower.includes("codex") || lower.includes("openai")) {
    return "openai";
  }
  return "other";
};

const assignModelColors = (
  items: { name: string; count: number }[],
): { name: string; color: string; count: number }[] => {
  const used = { anthropic: 0, google: 0, openai: 0, other: 0 };
  return items.map((item) => {
    const family = modelFamily(item.name);
    const palette = model_palettes[family];
    const color = palette[used[family] % palette.length]!;
    used[family] += 1;
    return { ...item, color };
  });
};

const escape = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const number = (value: number): string => value.toLocaleString("en-US");

const text = (
  x: number,
  y: number,
  content: string,
  size: number,
  color: string,
  weight = 400,
  anchor = "start",
): string =>
  `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" font-weight="${weight}" fill="${color}" text-anchor="${anchor}">${escape(content)}</text>`;

const frame = (
  x: number,
  y: number,
  width: number,
  height: number,
  layout: Layout,
  theme: Theme,
): string =>
  `<rect x="${(x + 0.5).toFixed(1)}" y="${(y + 0.5).toFixed(1)}" width="${(width - 1).toFixed(1)}" height="${(height - 1).toFixed(1)}" rx="${layout.radius}" fill="none" stroke="${theme.border}"/>`;

export const renderStats = (
  stats: Stats,
  organization = config.organization,
): Record<string, string> => {
  const active = stats.repositories.public + stats.repositories.private;
  const total_commits = stats.weekly_commits.reduce((sum, week) => sum + week.count, 0);

  const renderRepositories = (x: number, width: number, layout: Layout, theme: Theme): string[] => {
    const { padding: p, label, big, detail } = layout;
    const left = x + p;
    const line = detail * 1.55;
    const bottom = layout.top_height - p;
    return [
      frame(x, 0, width, layout.top_height, layout, theme),
      text(left, p + label, "Repositories", label, theme.muted, 600),
      text(left, p + label + big * 1.1, number(active), big, theme.text, 600),
      text(
        left,
        bottom - line * 2,
        `${number(stats.repositories.private)} private`,
        detail,
        theme.text,
      ),
      text(left, bottom - line, `${number(stats.repositories.public)} public`, detail, theme.text),
      text(left, bottom, `${number(stats.repositories.archived)} archived`, detail, theme.muted),
    ];
  };

  const renderCommits = (x: number, width: number, layout: Layout, theme: Theme): string[] => {
    const { padding: p, label, month } = layout;
    const x0 = x + p;
    const x1 = x + width - p;
    const parts = [
      frame(x, 0, width, layout.top_height, layout, theme),
      text(x0, p + label, "Commits in the last 52 weeks", label, theme.muted, 600),
      text(x1, p + label, number(total_commits), label, theme.text, 600, "end"),
    ];
    const chart_top = p + label * 2.2;
    const chart_height = layout.top_height - chart_top - p - month * 1.8;
    const max = Math.max(1, ...stats.weekly_commits.map((week) => week.count));
    const slot = (x1 - x0) / stats.weekly_commits.length;
    const bar_width = Math.max(1.5, slot - layout.bar_gap);
    stats.weekly_commits.forEach((week, index) => {
      const bar_x = x0 + index * slot;
      const bar_height = week.count === 0 ? 0 : Math.max(1.5, (week.count / max) * chart_height);
      parts.push(
        `<rect x="${bar_x.toFixed(2)}" y="${chart_top.toFixed(2)}" width="${bar_width.toFixed(2)}" height="${chart_height.toFixed(2)}" rx="1" fill="${theme.track}"/>`,
      );
      if (bar_height > 0) {
        parts.push(
          `<rect x="${bar_x.toFixed(2)}" y="${(chart_top + chart_height - bar_height).toFixed(2)}" width="${bar_width.toFixed(2)}" height="${bar_height.toFixed(2)}" rx="1" fill="${theme.bar}"/>`,
        );
      }

      const start = new Date(`${week.week_start}T00:00:00Z`);
      const previous =
        index === 0 ? null : new Date(`${stats.weekly_commits[index - 1]!.week_start}T00:00:00Z`);
      const center = bar_x + bar_width / 2;
      if (
        previous !== null &&
        start.getUTCMonth() !== previous.getUTCMonth() &&
        start.getUTCMonth() % layout.month_step === 0 &&
        center + month <= x1
      ) {
        parts.push(
          text(
            center,
            chart_top + chart_height + month * 1.5,
            months[start.getUTCMonth()]!,
            month,
            theme.muted,
            400,
            "middle",
          ),
        );
      }
    });
    return parts;
  };

  const languageRows = (layout: Layout): { name: string; color: string; ratio: number }[] => {
    const total = stats.languages.reduce((sum, language) => sum + language.bytes, 0);
    if (total === 0) {
      return [];
    }
    const top = stats.languages.slice(0, layout.top_languages).map((language) => ({
      name: language.name,
      color: language.color ?? "#8b949e",
      ratio: language.bytes / total,
    }));
    const rest = 1 - top.reduce((sum, language) => sum + language.ratio, 0);
    return rest > 0.001 ? [...top, { name: "Other", color: "#8b949e", ratio: rest }] : top;
  };

  const modelRows = (layout: Layout): { name: string; color: string; ratio: number }[] => {
    const models = stats.models ?? [];
    const total = models.reduce((sum, model) => sum + model.count, 0);
    if (total === 0) {
      return [];
    }
    const top = assignModelColors(models.slice(0, layout.top_languages)).map((model) => ({
      name: model.name,
      color: model.color,
      ratio: model.count / total,
    }));
    const rest = 1 - top.reduce((sum, model) => sum + model.ratio, 0);
    return rest > 0.001 ? [...top, { name: "Other", color: "#8b949e", ratio: rest }] : top;
  };

  const renderStackedBar = (
    y: number,
    title: string,
    clip_id: string,
    items: { name: string; color: string; ratio: number }[],
    layout: Layout,
    theme: Theme,
  ): { parts: string[]; height: number } => {
    const { padding: p, label, legend, legend_row, legend_columns, width } = layout;
    const rows = Math.ceil(items.length / legend_columns);
    const bar_top = y + p + label * 1.8;
    const bar_height = Math.round(label * 0.7);
    const legend_top = bar_top + bar_height + legend_row;
    const height = legend_top - y + (rows - 1) * legend_row + p;
    const bar_length = width - p * 2;
    const parts = [
      frame(0, y, width, height, layout, theme),
      text(p, y + p + label, title, label, theme.muted, 600),
      `<clipPath id="${clip_id}"><rect x="${p}" y="${bar_top.toFixed(1)}" width="${bar_length}" height="${bar_height}" rx="${bar_height / 2}"/></clipPath>`,
    ];
    let offset = p;
    const segments = items.map((item) => {
      const length = item.ratio * bar_length;
      const segment = `<rect x="${offset.toFixed(2)}" y="${bar_top.toFixed(1)}" width="${length.toFixed(2)}" height="${bar_height}" fill="${item.color}"/>`;
      offset += length;
      return segment;
    });
    parts.push(`<g clip-path="url(#${clip_id})">${segments.join("")}</g>`);

    const column_width = bar_length / legend_columns;
    const column_gap = legend * 2;
    items.forEach((item, index) => {
      const column = Math.floor(index / rows);
      const row = index % rows;
      const x = p + column * column_width;
      const legend_y = legend_top + row * legend_row;
      const right = x + column_width - (column === legend_columns - 1 ? 0 : column_gap);
      const radius = legend * 0.36;
      parts.push(
        `<circle cx="${(x + radius).toFixed(1)}" cy="${(legend_y - legend * 0.36).toFixed(1)}" r="${radius.toFixed(1)}" fill="${item.color}"/>`,
      );
      parts.push(text(x + radius * 2 + legend * 0.5, legend_y, item.name, legend, theme.text, 600));
      parts.push(
        text(right, legend_y, `${(item.ratio * 100).toFixed(1)}%`, legend, theme.muted, 400, "end"),
      );
    });
    return { parts, height };
  };

  const render = (layout: Layout, theme: Theme): string => {
    const unit = (layout.width - layout.gap) / 3;
    const language_rows = languageRows(layout);
    const languages = renderStackedBar(
      layout.top_height + layout.gap,
      "Languages",
      "language-bar",
      language_rows,
      layout,
      theme,
    );
    const model_rows = modelRows(layout);
    const models =
      model_rows.length > 0
        ? renderStackedBar(
            layout.top_height + layout.gap + languages.height + layout.gap,
            "Models in the last 6 months",
            "model-bar",
            model_rows,
            layout,
            theme,
          )
        : null;
    const height = Math.ceil(
      layout.top_height +
        layout.gap +
        languages.height +
        (models === null ? 0 : layout.gap + models.height),
    );
    const summary_parts = [
      `${number(active)} repositories`,
      `${number(total_commits)} commits in the last 52 weeks`,
      `languages: ${language_rows
        .map((language) => `${language.name} ${(language.ratio * 100).toFixed(1)}%`)
        .join(", ")}`,
    ];
    if (model_rows.length > 0) {
      summary_parts.push(
        `models in the last 6 months: ${model_rows
          .map((model) => `${model.name} ${(model.ratio * 100).toFixed(1)}%`)
          .join(", ")}`,
      );
    }
    const summary = summary_parts.join("; ");
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${height}" viewBox="0 0 ${layout.width} ${height}" font-family='${font}'>`,
      `<title>${escape(organization)} on GitHub: ${escape(summary)}</title>`,
      ...renderRepositories(0, unit, layout, theme),
      ...renderCommits(unit + layout.gap, unit * 2, layout, theme),
      ...languages.parts,
      ...(models?.parts ?? []),
      "</svg>",
      "",
    ].join("\n");
  };

  const files: Record<string, string> = {};
  for (const [layout_name, layout] of Object.entries(layouts)) {
    for (const [theme_name, theme] of Object.entries(themes)) {
      files[`stats-${layout_name}-${theme_name}.svg`] = render(layout, theme);
    }
  }
  return files;
};
