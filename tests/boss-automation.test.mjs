import assert from "node:assert/strict";
import test from "node:test";
import {
  buildChromeLaunchArgs,
  makeGreeting,
  parseCandidateListOutput,
  parseRecommendOutput,
  scoreCandidate,
  scoreWorkflowPriority,
} from "../skill/scripts/boss-automation.mjs";

const job = {
  jobName: "新媒体运营",
  city: "深圳",
  minYears: 3,
  requiredKeywords: ["公众号", "短视频"],
  preferredEducation: "本科",
  greetThreshold: 70,
};

test("轻量 CDP 登录始终使用专用端口与持久 Profile", () => {
  const args = buildChromeLaunchArgs(
    {
      remoteDebuggingPort: "53471",
      userDataDir: "/tmp/workbuddy-boss-profile",
      profileDirectory: "Default",
    },
    "https://www.zhipin.com/web/user/?ka=header-login",
  );
  assert.deepEqual(args, [
    "--remote-debugging-port=53471",
    "--user-data-dir=/tmp/workbuddy-boss-profile",
    "--no-first-run",
    "--no-default-browser-check",
    "--profile-directory=Default",
    "https://www.zhipin.com/web/user/?ka=header-login",
  ]);
});

test("满足全部条件的候选人达到自动沟通阈值", () => {
  const candidate = {
    city: "深圳",
    years: 4,
    education: "本科",
    skills: ["公众号", "短视频"],
    summary: "负责内容运营",
  };
  const result = scoreCandidate(candidate, job);
  assert.equal(result.score, 100);
  assert.ok(result.score >= job.greetThreshold);
});

test("缺少关键条件的候选人进入自动跳过分支", () => {
  const candidate = {
    city: "广州",
    years: 1,
    education: "大专",
    skills: ["文案"],
    summary: "品牌文案",
  };
  const result = scoreCandidate(candidate, job);
  assert.equal(result.score, 0);
  assert.ok(result.score < job.greetThreshold);
});

test("招呼语包含岗位与候选人优势", () => {
  const candidate = {
    years: 5,
  };
  const result = {
    matchedKeywords: ["公众号", "短视频"],
  };
  const greeting = makeGreeting(candidate, job, result);
  assert.match(greeting, /5年/);
  assert.match(greeting, /公众号和短视频/);
  assert.match(greeting, /新媒体运营/);
});

test("真实推荐输出可解析且不会混入分组空项", () => {
  const stdout = `当前岗位：新媒体运营
推荐列表（按来源分组）：共 2 人。

常规推荐（2）
  - 1. 张三 | 看过｜薪资:15-20K｜信息:28岁 5年 本科｜期望:深圳 新媒体运营｜经历:某公司｜可打招呼
    优势: 公众号与短视频经验
  - 2. 李四｜薪资:12-18K｜信息:26岁 3年 本科｜已打招呼
    优势: 内容策划

打招呼产生的推荐（0）
  - 暂无`;
  const candidates = parseRecommendOutput(stdout);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].name, "张三");
  assert.equal(candidates[0].viewed, true);
  assert.equal(candidates[0].canGreet, true);
  assert.equal(candidates[1].name, "李四");
  assert.equal(candidates[1].canGreet, false);
});

test("真实沟通列表输出可结构化", () => {
  const stdout = `沟通列表共 2 人，其中 1 人有未读消息。
候选人明细：
1. 张三｜新媒体运营｜未读:2｜时间:10:30｜消息:您好
2. 李四｜内容运营｜时间:昨天｜消息:已读`;
  const candidates = parseCandidateListOutput(stdout);
  assert.deepEqual(candidates, [
    {
      index: 1,
      name: "张三",
      job: "新媒体运营",
      unreadCount: 2,
      time: "10:30",
      message: "您好",
    },
    {
      index: 2,
      name: "李四",
      job: "内容运营",
      unreadCount: 0,
      time: "昨天",
      message: "已读",
    },
  ]);
});

test("真实沟通候选人只按工作流信号排序，不做录用评价", () => {
  const priority = scoreWorkflowPriority(
    {
      job: "新媒体运营",
      unreadCount: 2,
      time: "10:30",
    },
    job,
  );
  assert.equal(priority.workflowPriority, 90);
  assert.equal(priority.scoreMeaning, "处理优先级，不是录用评价");
  assert.deepEqual(priority.workflowReasons, [
    "有2条未读消息",
    "会话岗位匹配：新媒体运营",
    "最近有会话：10:30",
  ]);
});
