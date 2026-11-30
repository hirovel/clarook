// 由 scripts/update-models.ts 从 models.dev 生成(2026-11-30),不要手改;pnpm models:update 重取。
import type { Registry } from "./registry.js";

export const SNAPSHOT_DATE = "2026-11-30";

export const SNAPSHOT: Registry = {
  openai: {
    id: "openai",
    name: "OpenAI",
    npm: "@ai-sdk/openai",
    env: ["OPENAI_API_KEY"],
    models: {
      "gpt-5.6": {
        id: "gpt-5.6",
        name: "GPT-5.6",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 4,
          output: 20,
          cache_read: 0.4,
          cache_write: 5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6.1-sol": {
        id: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-image-2": {
        id: "gpt-image-2",
        name: "gpt-image-2",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 0,
          input: 0,
          output: 0,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-image-1.5": {
        id: "gpt-image-1.5",
        name: "gpt-image-1.5",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 0,
          input: 0,
          output: 0,
        },
        cost: {
          input: 5,
          output: 10,
          cache_read: 1.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5.5-pro": {
        id: "gpt-5.5-pro",
        name: "GPT-5.5 Pro",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 30,
          output: 180,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5": {
        id: "gpt-5",
        name: "GPT-5",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["minimal", "low", "medium", "high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 1.25,
          output: 10,
          cache_read: 0.125,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-4o-2024-08-06": {
        id: "gpt-4o-2024-08-06",
        name: "GPT-4o (2024-08-06)",
        reasoning: false,
        tool_call: true,
        limit: {
          context: 128000,
          output: 16384,
        },
        cost: {
          input: 2.5,
          output: 10,
          cache_read: 1.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "chatgpt-image-latest": {
        id: "chatgpt-image-latest",
        name: "chatgpt-image-latest",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 0,
          input: 0,
          output: 0,
        },
        cost: {
          input: 5,
          output: 10,
          cache_read: 1.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5.4-pro": {
        id: "gpt-5.4-pro",
        name: "GPT-5.4 Pro",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 30,
          output: 180,
        },
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-6.1-terra": {
        id: "gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 1,
          output: 5,
          cache_read: 0.05,
          cache_write: 1.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-4o-2024-11-20": {
        id: "gpt-4o-2024-11-20",
        name: "GPT-4o (2024-11-20)",
        reasoning: false,
        tool_call: true,
        limit: {
          context: 128000,
          output: 16384,
        },
        cost: {
          input: 2.5,
          output: 10,
          cache_read: 1.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "text-embedding-ada-002": {
        id: "text-embedding-ada-002",
        name: "text-embedding-ada-002",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 8192,
          output: 1536,
        },
        cost: {
          input: 0.1,
          output: 0,
        },
        modalities: {
          input: ["text"],
        },
      },
      "gpt-6.2-sol-healthcare": {
        id: "gpt-6.2-sol-healthcare",
        name: "GPT-6.2 Sol Healthcare",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.2": {
        id: "gpt-5.2",
        name: "GPT-5.2",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 1.75,
          output: 14,
          cache_read: 0.175,
        },
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5.1": {
        id: "gpt-5.1",
        name: "GPT-5.1",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 1.25,
          output: 10,
          cache_read: 0.125,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5.5": {
        id: "gpt-5.5",
        name: "GPT-5.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 5,
          output: 30,
          cache_read: 0.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6.1-sol-healthcare": {
        id: "gpt-6.1-sol-healthcare",
        name: "GPT-6.1 Sol Healthcare",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6-astra": {
        id: "gpt-6-astra",
        name: "GPT-6 Astra",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 10,
          output: 50,
          cache_read: 1,
          cache_write: 12.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.2-pro": {
        id: "gpt-5.2-pro",
        name: "GPT-5.2 Pro",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 21,
          output: 168,
        },
        modalities: {
          input: ["text", "image"],
        },
      },
      "o3-pro": {
        id: "o3-pro",
        name: "o3-pro",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 100000,
        },
        cost: {
          input: 20,
          output: 80,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-4.1": {
        id: "gpt-4.1",
        name: "GPT-4.1",
        reasoning: false,
        tool_call: true,
        limit: {
          context: 1047576,
          output: 32768,
        },
        cost: {
          input: 2,
          output: 8,
          cache_read: 0.5,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.4-nano": {
        id: "gpt-5.4-nano",
        name: "GPT-5.4 nano",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 0.2,
          output: 1.25,
          cache_read: 0.02,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-4o-mini": {
        id: "gpt-4o-mini",
        name: "GPT-4o mini",
        reasoning: false,
        tool_call: true,
        limit: {
          context: 128000,
          output: 16384,
        },
        cost: {
          input: 0.15,
          output: 0.6,
          cache_read: 0.075,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6-luna": {
        id: "gpt-6-luna",
        name: "GPT-6 Luna",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 0.1,
          output: 0.5,
          cache_read: 0.01,
          cache_write: 0.125,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.6-terra": {
        id: "gpt-5.6-terra",
        name: "GPT-5.6 Terra",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 12,
          cache_read: 0.2,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5-mini": {
        id: "gpt-5-mini",
        name: "GPT-5 Mini",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["minimal", "low", "medium", "high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 0.25,
          output: 2,
          cache_read: 0.025,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5-nano": {
        id: "gpt-5-nano",
        name: "GPT-5 Nano",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["minimal", "low", "medium", "high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 0.05,
          output: 0.4,
          cache_read: 0.005,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5.4-mini": {
        id: "gpt-5.4-mini",
        name: "GPT-5.4 mini",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 0.75,
          output: 4.5,
          cache_read: 0.075,
        },
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-image-1-mini": {
        id: "gpt-image-1-mini",
        name: "gpt-image-1-mini",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 0,
          input: 0,
          output: 0,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "text-embedding-3-large": {
        id: "text-embedding-3-large",
        name: "text-embedding-3-large",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 8191,
          output: 3072,
        },
        cost: {
          input: 0.13,
          output: 0,
        },
        modalities: {
          input: ["text"],
        },
      },
      "gpt-4.1-mini": {
        id: "gpt-4.1-mini",
        name: "GPT-4.1 mini",
        reasoning: false,
        tool_call: true,
        limit: {
          context: 1047576,
          output: 32768,
        },
        cost: {
          input: 0.4,
          output: 1.6,
          cache_read: 0.1,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-4o": {
        id: "gpt-4o",
        name: "GPT-4o",
        reasoning: false,
        tool_call: true,
        limit: {
          context: 128000,
          output: 16384,
        },
        cost: {
          input: 2.5,
          output: 10,
          cache_read: 1.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.6-sol": {
        id: "gpt-5.6-sol",
        name: "GPT-5.6 Sol",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 4,
          output: 20,
          cache_read: 0.4,
          cache_write: 5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.4": {
        id: "gpt-5.4",
        name: "GPT-5.4",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2.5,
          output: 15,
          cache_read: 0.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6.2-sol": {
        id: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-5.6-luna": {
        id: "gpt-5.6-luna",
        name: "GPT-5.6 Luna",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 0.2,
          output: 1.2,
          cache_read: 0.02,
          cache_write: 0.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      o3: {
        id: "o3",
        name: "o3",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 100000,
        },
        cost: {
          input: 2,
          output: 8,
          cache_read: 0.5,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6.2-astra": {
        id: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 8,
          output: 40,
          cache_read: 0.4,
          cache_write: 10,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6.2-astra-healthcare": {
        id: "gpt-6.2-astra-healthcare",
        name: "GPT-6.2 Astra Healthcare",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 8,
          output: 40,
          cache_read: 0.4,
          cache_write: 10,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6-sol": {
        id: "gpt-6-sol",
        name: "GPT-6 Sol",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.2,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "text-embedding-3-small": {
        id: "text-embedding-3-small",
        name: "text-embedding-3-small",
        reasoning: false,
        tool_call: false,
        limit: {
          context: 8191,
          output: 1536,
        },
        cost: {
          input: 0.02,
          output: 0,
        },
        modalities: {
          input: ["text"],
        },
      },
      "gpt-5-pro": {
        id: "gpt-5-pro",
        name: "GPT-5 Pro",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["high"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 272000,
        },
        cost: {
          input: 15,
          output: 120,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "gpt-5.3-codex": {
        id: "gpt-5.3-codex",
        name: "GPT-5.3 Codex",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 1.75,
          output: 14,
          cache_read: 0.175,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-6-astra-healthcare": {
        id: "gpt-6-astra-healthcare",
        name: "GPT-6 Astra Healthcare",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 10,
          output: 50,
          cache_read: 1,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-daybreak-blue-latest": {
        id: "gpt-daybreak-blue-latest",
        name: "Daybreak Blue",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1050000,
          input: 922000,
          output: 128000,
        },
        cost: {
          input: 4,
          output: 20,
          cache_read: 0.4,
          cache_write: 5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "gpt-daybreak-red-latest": {
        id: "gpt-daybreak-red-latest",
        name: "Daybreak Red",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 400000,
          input: 272000,
          output: 128000,
        },
        cost: {
          input: 12.5,
          output: 75,
          cache_read: 1.25,
          cache_write: 15.625,
        },
        modalities: {
          input: ["text", "image"],
        },
      },
    },
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    api: "https://api.deepseek.com",
    npm: "@ai-sdk/openai-compatible",
    env: ["DEEPSEEK_API_KEY"],
    models: {
      "deepseek-flash": {
        id: "deepseek-flash",
        name: "DeepSeek V4.1 Flash 1017",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "high", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1048576,
          output: 393216,
        },
        cost: {
          input: 0.15,
          output: 0.6,
          cache_read: 0.003,
        },
        modalities: {
          input: ["text", "image"],
        },
      },
      "deepseek-v4-pro": {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "high", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1048576,
          output: 393216,
        },
        cost: {
          input: 0.66,
          output: 1.98,
          cache_read: 0.022,
        },
        modalities: {
          input: ["text"],
        },
      },
      "deepseek-v4-flash": {
        id: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "high", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1048576,
          output: 393216,
        },
        cost: {
          input: 0.15,
          output: 0.6,
          cache_read: 0.003,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
      "deepseek-v4-flash-vision-exp": {
        id: "deepseek-v4-flash-vision-exp",
        name: "DeepSeek V4 Flash Vision Exp",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "high", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1048576,
          output: 393216,
        },
        cost: {
          input: 0.15,
          output: 0.6,
          cache_read: 0.003,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image"],
        },
      },
    },
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    npm: "@ai-sdk/anthropic",
    env: ["ANTHROPIC_API_KEY"],
    models: {
      "claude-opus-4-7": {
        id: "claude-opus-4-7",
        name: "Claude Opus 4.7",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 5,
          output: 25,
          cache_read: 0.5,
          cache_write: 6.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-opus-4-5-20251101": {
        id: "claude-opus-4-5-20251101",
        name: "Claude Opus 4.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high"],
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 64000,
        },
        cost: {
          input: 5,
          output: 25,
          cache_read: 0.5,
          cache_write: 6.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-opus-4-8": {
        id: "claude-opus-4-8",
        name: "Claude Opus 4.8",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 5,
          output: 25,
          cache_read: 0.5,
          cache_write: 6.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-haiku-5-5": {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 0.1,
          output: 0.5,
          cache_read: 0.01,
          cache_write: 0.125,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-sonnet-4-5": {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5 (latest)",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 64000,
        },
        cost: {
          input: 3,
          output: 15,
          cache_read: 0.3,
          cache_write: 3.75,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-opus-5": {
        id: "claude-opus-5",
        name: "Claude Opus 5",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 5,
          output: 25,
          cache_read: 0.5,
          cache_write: 6.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-sonnet-5-5": {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-fable-5-1": {
        id: "claude-fable-5-1",
        name: "Claude Fable 5.1",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 10,
          output: 50,
          cache_read: 0.25,
          cache_write: 12.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-sonnet-5": {
        id: "claude-sonnet-5",
        name: "Claude Sonnet 5",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.2,
          cache_write: 2.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-opus-5-5": {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 4,
          output: 20,
          cache_read: 0.2,
          cache_write: 5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-haiku-4-5-20251001": {
        id: "claude-haiku-4-5-20251001",
        name: "Claude Haiku 4.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 64000,
        },
        cost: {
          input: 1,
          output: 5,
          cache_read: 0.1,
          cache_write: 1.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-fable-5-2": {
        id: "claude-fable-5-2",
        name: "Claude Fable 5.2",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 8,
          output: 40,
          cache_read: 0.2,
          cache_write: 10,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-sonnet-4-6": {
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "max"],
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 3,
          output: 15,
          cache_read: 0.3,
          cache_write: 3.75,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-haiku-4-5": {
        id: "claude-haiku-4-5",
        name: "Claude Haiku 4.5 (latest)",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 64000,
        },
        cost: {
          input: 1,
          output: 5,
          cache_read: 0.1,
          cache_write: 1.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-sonnet-4-5-20250929": {
        id: "claude-sonnet-4-5-20250929",
        name: "Claude Sonnet 4.5",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 64000,
        },
        cost: {
          input: 3,
          output: 15,
          cache_read: 0.3,
          cache_write: 3.75,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-opus-4-5": {
        id: "claude-opus-4-5",
        name: "Claude Opus 4.5 (latest)",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high"],
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 200000,
          output: 64000,
        },
        cost: {
          input: 5,
          output: 25,
          cache_read: 0.5,
          cache_write: 6.25,
        },
        status: "deprecated",
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-opus-4-6": {
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        reasoning: true,
        reasoning_options: [
          {
            type: "toggle",
          },
          {
            type: "effort",
            values: ["low", "medium", "high", "max"],
          },
          {
            type: "budget_tokens",
            min: 1024,
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 5,
          output: 25,
          cache_read: 0.5,
          cache_write: 6.25,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
      "claude-fable-5": {
        id: "claude-fable-5",
        name: "Claude Fable 5",
        reasoning: true,
        reasoning_options: [
          {
            type: "effort",
            values: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        tool_call: true,
        limit: {
          context: 1000000,
          output: 128000,
        },
        cost: {
          input: 10,
          output: 50,
          cache_read: 1,
          cache_write: 12.5,
        },
        modalities: {
          input: ["text", "image", "pdf"],
        },
      },
    },
  },
};
