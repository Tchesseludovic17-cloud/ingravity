import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { checkActionHandler } from "./routes/check-action";
import { agentsApiRouter, agentsPageRouter } from "./routes/agents";
import approvalsRouter from "./routes/approvals";
import ruleVersionsRouter from "./routes/rule-versions";
import dashboardRouter from "./routes/dashboard";
import loginRouter from "./routes/login";
import mcpRouter from "./routes/mcp";
import { logger } from "./lib/logger";
import { requireAgentOrAdmin } from "./middlewares/api-key";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(loginRouter);
app.use(agentsPageRouter);
app.use(dashboardRouter);

// The direct path is available for the requested POST /check-action endpoint.
app.post("/check-action", requireAgentOrAdmin, checkActionHandler);
app.use(mcpRouter);

// Keep the workspace's existing /api namespace working as well.
app.use("/api", agentsApiRouter);
app.use("/api", approvalsRouter);
app.use("/api", ruleVersionsRouter);
app.use("/api", router);
app.use("/api", mcpRouter);

export default app;
