import express, { Application } from "express";
import { errorHandler } from "./shared/utils/error-handler.js";
import { notFoundRouteHandler } from "./shared/utils/not-found-route-handler.js";

import { requestDataInfo } from "./shared/middleware/client-info.middleware.js";
import { MetricsRoutes } from "./routes/metrics.route.ts";
import { MetricsController } from "./controllers/metrics.controller.ts";
import MetricsService from "./services/metrics.service.ts";
import { UserRoutes } from "./routes/user.routes.ts";
import cookieParser from 'cookie-parser';
import { PermissionsRoutes } from "./routes/permissions.route.ts";
import { RolesRoutes } from "./routes/roles.routes.ts";
import { env } from "./config/enviroment.ts";

export function createApp(): Application {
    const app = express();

    if (env.node_env === 'dev') {
        // confiar en ips dinamicas desde postman en local
        app.set('trust proxy', 'loopback');
    }

    // Confiar en el proxy para que req.ip funcione bien si estás detrás de Nginx/Docker
    app.enable('trust proxy')

    // 1. Para parsear peticiones con formato JSON (el estándar de tu API / Postman)
    app.use(express.json());

    // 2. Para parsear peticiones con formato "application/x-www-form-urlencoded"
    app.use(express.urlencoded({ extended: true }));

    // 3. Para parsear cookies
    app.use(cookieParser());

    // 3. Extraer IP y User Agent globalmente
    app.use(requestDataInfo);

    app.get("/health", (_req, res) => {
        res.json({
            success: true,
            service: "auth-service",
            status: "ok",
        });
    });

    app.use(new MetricsController(new MetricsService()).metricsCounter);
    app.use(new MetricsRoutes().BuildRoutes())
    app.use('/api/v1/users', new UserRoutes().BuildRoutes());
    app.use('/api/v1/permissions', new PermissionsRoutes().BuildRoutes());
    app.use('/api/v1/roles', new RolesRoutes().BuildRoutes());
    app.use(notFoundRouteHandler); // ruta no encontrada
    app.use(errorHandler); // manejador de errores generico


    return app;
}