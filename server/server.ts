import backups from "./routes/backups";
import billdeskOrders from "./routes/billdeskOrders";
import {checkDueOrders} from "./lib/billdeskReconcile";
import billdeskWebhook from "./routes/billdesk";
import billdeskReturn from "./routes/billdeskReturn";
import reportCards from "./routes/reportCards";
import { dispatchParentAlerts } from "./lib/parentAlertDelivery";
import studentFeedback from "./routes/studentFeedback";
import express, { Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import AuthRouter from "./routes/auth"
import { playReviewOnly } from "./middleware/playReview";
import ClassRouter from "./routes/class"
import StudentRouter from "./routes/student"
import TeacherRouter from "./routes/teacher"
import UserRouter from "./routes/user"
import StudentAttendanceRouter from "./routes/studentAttendance"
import ComplaintsRouter from "./routes/complaints"
import GetRouter from "./routes/get"
import NotificationsRouter from "./routes/notifications"
import PermissionRouter from "./routes/permission"
import HomeworkRouter from "./routes/homework"
import ExpensesRouter from "./routes/expenses"
import ParentRouter from "./routes/parent"
import DriverTripsRouter from "./routes/driverTrips"
import BusesRouter from "./routes/buses"
import prisma from "./prisma/client";
import { startHolidayDispatch } from "./lib/schoolHoliday";
import { scheduleAttendanceFinalization } from "./lib/finalizeAttendance";
import { scheduleAttendanceReminders } from "./lib/attendanceReminderJob";
import { serverCache } from "./utils/cache";
import { AuthRequest, auth, isExecutiveRole } from "./middleware/auth";
dotenv.config();


const app = express();
app.disable("etag");
app.use(helmet());
app.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    next();
});
app.use(cors());
app.use(playReviewOnly);
app.use("/payments/billdesk/webhook", billdeskWebhook);
app.use("/payments/billdesk/return", billdeskReturn);
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ limit: "5mb", extended: true }));

type ServiceHealth = {
    status: "up" | "down" | "configured" | "not_configured";
    message: string;
    details?: Record<string, unknown>;
};

const maskValue = (value?: string) => {
    if (!value) return null;
    if (value.length <= 8) return "***";
    return `${value.slice(0, 4)}...${value.slice(-4)}`;
};

const normalizeSupabaseUrl = () => {
    return process.env.SUPABASE_URL?.replace(/\/rest\/v1\/?$/, "").replace(/\/+$/, "");
};

const checkDatabase = async (): Promise<ServiceHealth> => {
    try {
        const timeout = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error("Database health check timed out after 5 seconds")), 5000);
        });
        await Promise.race([prisma.$queryRaw`SELECT 1`, timeout]);
        return {
            status: "up",
            message: "Database connection is working"
        };
    } catch (err) {
        return {
            status: "down",
            message: "Database connection failed",
            details: {
                error: err instanceof Error ? err.message : "Unknown database error"
            }
        };
    }
};

const checkMailService = (): ServiceHealth => {
    const hasMailApi = Boolean(process.env.MAIL_API);
    const hasMailId = Boolean(process.env.MAIL_ID);
    const hasMailPassword = Boolean(process.env.MAIL_PASSWORD);
    const configured = hasMailApi && hasMailId && hasMailPassword;

    return {
        status: configured ? "configured" : "not_configured",
        message: configured
            ? "Mail service configuration is set"
            : "Mail service configuration is incomplete",
        details: {
            mailApiConfigured: hasMailApi,
            mailIdConfigured: hasMailId,
            mailPasswordConfigured: hasMailPassword,
            mailId: maskValue(process.env.MAIL_ID)
        }
    };
};

const checkSupabaseStorage = async (): Promise<ServiceHealth> => {
    const supabaseUrl = normalizeSupabaseUrl();
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bucketProfiles = process.env.SUPABASE_USER_PROFILES_BUCKET ?? "user-profiles";

    if (!supabaseUrl || !serviceRoleKey) {
        return {
            status: "not_configured",
            message: "Supabase Storage configuration is incomplete",
            details: {
                supabaseUrlConfigured: Boolean(supabaseUrl),
                serviceRoleKeyConfigured: Boolean(serviceRoleKey),
            }
        };
    }

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4000);
        // Teacher attendance is on hold. Do not probe its Storage bucket from health checks.
        const resProf = await fetch(`${supabaseUrl}/storage/v1/bucket/${bucketProfiles}`, {
            method: "GET",
            headers: { Authorization: `Bearer ${serviceRoleKey}`, apikey: serviceRoleKey },
            signal: controller.signal
        }).catch(() => null);
        clearTimeout(timeout);

        const profOk = resProf?.ok ?? false;

        if (!profOk) {
            return {
                status: "down",
                message: "Supabase Storage bucket check failed",
                details: { bucketProfiles: profOk }
            };
        }

        return {
            status: "up",
            message: "Supabase Storage bucket is reachable",
            details: { bucketProfiles: profOk }
        };
    } catch (err) {
        return {
            status: "down",
            message: "Supabase Storage check failed",
            details: { error: err instanceof Error ? err.message : "Unknown Supabase Storage error" }
        };
    }
};

const checkJwt = (): ServiceHealth => {
    return {
        status: process.env.JWT_SECRET ? "configured" : "not_configured",
        message: process.env.JWT_SECRET ? "JWT secret is configured" : "JWT secret is missing"
    };
};

const getHealthCheckResponse = async (_req: Request, res: Response) => {
    try {
        const [database, supabaseStorage] = await Promise.all([
            checkDatabase(),
            checkSupabaseStorage()
        ]);

        const services = {
            server: {
                status: "up",
                message: "Backend server is live"
            },
            database,
            mail: checkMailService(),
            supabaseStorage,
            jwt: checkJwt()
        };

        const allHealthy = Object.values(services).every((service) => {
            return service.status === "up" || service.status === "configured";
        });

        return res.status(allHealthy ? 200 : 503).json({
            status: allHealthy ? "healthy" : "unhealthy",
            message: allHealthy
                ? "Backend server is live and required services are ready"
                : "Backend server is live but one or more services need attention",
            timestamp: new Date().toISOString(),
            uptimeSeconds: Math.floor(process.uptime()),
            environment: process.env.NODE_ENV ?? "development",
            services
        });
    } catch(err) {
        console.log(err);
        return res.status(500).json({
            status: "error",
            message: "Health check failed",
            timestamp: new Date().toISOString()
        });
    }
};

app.get("/health-check", getHealthCheckResponse);
// Lightweight liveness endpoint used by clients to check API reachability.
// Keep it free of database and Supabase Storage calls so reconnect events do
// not fan out into repeated dependency checks.
app.get("/health", (_req: Request, res: Response) => {
    return res.status(200).json({
        status: "healthy",
        message: "Backend server is live",
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
    });
});
app.get("/health/database", async (_req: Request, res: Response) => {
    const database = await checkDatabase();
    return res.status(database.status === "up" ? 200 : 503).json({
        status: database.status === "up" ? "healthy" : "unhealthy",
        database,
        timestamp: new Date().toISOString(),
    });
});

app.use("/admin/backups", backups);
app.use("/", UserRouter);
app.use("/attendance", StudentAttendanceRouter);
app.use("/complaints", ComplaintsRouter);
app.use("/auth", AuthRouter);
app.use("/report-cards", reportCards);
app.use("/student-feedback", studentFeedback);
app.use("/class", ClassRouter);
app.use("/student", StudentRouter);
app.use("/teacher", TeacherRouter);
app.use("/get", GetRouter);
app.use("/notifications", NotificationsRouter);
app.use("/payments/billdesk", billdeskOrders);
app.use("/parent", ParentRouter);
setInterval(() => { void checkDueOrders().catch(() => console.warn("BillDesk reconciliation unavailable")); }, 20_000).unref();
app.use("/driver", DriverTripsRouter);
app.use("/bus", BusesRouter);
app.use("/permission", PermissionRouter);
app.use("/homework", HomeworkRouter);
app.use("/expenses", ExpensesRouter);

// ─── Memory monitoring endpoint ───────────────────────────────────────────────
app.get("/health/memory", auth, (req: AuthRequest, res: Response) => {
    if (!isExecutiveRole(req.user?.role)) {
        return res.status(403).json({ message: "Only executive users can access memory diagnostics" });
    }
    const mem = process.memoryUsage();
    const toMB = (bytes: number) => (bytes / 1024 / 1024).toFixed(2);
    const cacheStats = serverCache.stats();
    return res.json({
        heapUsedMB: toMB(mem.heapUsed),
        heapTotalMB: toMB(mem.heapTotal),
        rssMB: toMB(mem.rss),
        externalMB: toMB(mem.external),
        cache: cacheStats,
        uptimeSeconds: Math.floor(process.uptime()),
    });
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => {
    console.log(`Your server is running on port ${port}`);
    scheduleAttendanceFinalization();
    scheduleAttendanceReminders();
    startHolidayDispatch();
    void dispatchParentAlerts();
    setInterval(() => void dispatchParentAlerts(), 60_000).unref();
});

// ─── OOM Prevention Watchdog ──────────────────────────────────────────────────
// Every 30s, check if heap exceeds 320MB. If so, flush cache to reclaim RAM.
const HEAP_DANGER_BYTES = 320 * 1024 * 1024;
const memoryWatchdog = setInterval(() => {
    const { heapUsed } = process.memoryUsage();
    if (heapUsed > HEAP_DANGER_BYTES) {
        console.warn(`[Memory Watchdog] Heap at ${(heapUsed / 1024 / 1024).toFixed(1)}MB — flushing cache`);
        serverCache.clear();
        if (global.gc) global.gc();
    }
}, 30000);
memoryWatchdog.unref();

server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
        console.error(`Port ${port} is already in use. Stop the existing backend process before starting another one.`);
    } else {
        console.error("Backend server failed to start:", error);
    }
    process.exitCode = 1;
});
