import { env } from '../config/enviroment.ts';
import { RedisBootstrap } from '../config/redis.ts';
import { UnitOfWork } from '../config/unitOfWork.ts';
import { RolePermissionRepository } from '../repository/permission/role-permission.repository.ts';
import {
	UserRoleRepository,
	GetUserRolesResponse
} from '../repository/user/user_role.repository.ts';
import {
	ROOT_SESSION_REDIS_NAME,
	ROOT_ROLES_PERMISSIONS_REDIS_NAME,
	ROOT_SESSION_USER_REDIS_NAME
} from '../shared/types/events.type.ts';

export class RedisStoreService {
	constructor(
		private readonly _redisInstance: RedisBootstrap,
		private readonly _unitOfWork: UnitOfWork
	) {}

	async deleteLoginSession(user_id: number, session_id: string): Promise<void> {
		const publisher = this._redisInstance.getPublisher();
		const redisLoginKey = `${ROOT_SESSION_REDIS_NAME}:${session_id}`;
		const redisUserSessionsKey = `${ROOT_SESSION_USER_REDIS_NAME}:${user_id}`;

		// Eliminar el registro individual de la sesión.
		await publisher.del(redisLoginKey);

		// Eliminar la referencia del índice del usuario.
		await publisher.zRem(redisUserSessionsKey, session_id);

		// Recalcular la expiración de los permisos.
		await this.synchronizePermissionsExpiration(user_id);
	}

	private async synchronizePermissionsExpiration(user_id: number): Promise<void> {
		const publisher = this._redisInstance.getPublisher();
		const redisPermissionsKey = `${ROOT_ROLES_PERMISSIONS_REDIS_NAME}:${user_id}`;
		const redisUserSessionsKey = `${ROOT_SESSION_USER_REDIS_NAME}:${user_id}`;

		// Eliminar referencias a sesiones vencidas.
		await publisher.zRemRangeByScore(redisUserSessionsKey, '-inf', Date.now());

		// Obtener la sesión con mayor fecha de expiración.
		const sessions = await publisher.zRangeWithScores(redisUserSessionsKey, 0, 0, { REV: true });

		// Si no quedan sesiones, eliminar permisos e índice.
		if (sessions.length === 0) {
			await publisher.del([redisPermissionsKey, redisUserSessionsKey]);

			return;
		}

		const expiration = sessions[0]!.score;

		// Garantizar que existan los roles y permisos.
		await this.getOrLoadPermissions(user_id);
		// Sincronizar ambas expiraciones.
		await publisher.pExpireAt(redisPermissionsKey, expiration);
		await publisher.pExpireAt(redisUserSessionsKey, expiration);
	}
	private async getOrLoadPermissions(user_id: number): Promise<{
		roles: GetUserRolesResponse[];
		permissions: string[];
	}> {
		return await this._unitOfWork.execute(async ({ rolePermissions, userRoles }) => {
			const publisher = this._redisInstance.getPublisher();
			const redisPermissionsKey = `${ROOT_ROLES_PERMISSIONS_REDIS_NAME}:${user_id}`;

			// Buscar los roles y permisos en Redis.
			const cached = await publisher.hGetAll(redisPermissionsKey);

			// Si ambos campos existen, devolverlos deserializados.
			if (cached.roles !== undefined && cached.permissions !== undefined) {
				return {
					roles: JSON.parse(cached.roles),
					permissions: JSON.parse(cached.permissions)
				};
			}

			// Si no existen, consultar PostgreSQL.
			const [roles, permissions] = await Promise.all([
				userRoles.getRolesByUserId(user_id),
				rolePermissions.getPermissionsByRoleIdAndUserId(user_id)
			]);

			const result = {
				roles,
				permissions: permissions.map((permission) => permission.code)
			};

			// Almacenar los resultados en Redis.
			await publisher.hSet(redisPermissionsKey, {
				roles: JSON.stringify(result.roles),
				permissions: JSON.stringify(result.permissions)
			});

			return result;
		});
	}
	async saveLoginSession(
		user_id: number,
		session_id: string,
		user_agent: string,
		ip_address: string
	): Promise<void> {
		const publisher = this._redisInstance.getPublisher();
		const redisLoginKey = `${ROOT_SESSION_REDIS_NAME}:${session_id}`;
		const redisUserSessionsKey = `${ROOT_SESSION_USER_REDIS_NAME}:${user_id}`;
		const expiration = Date.now() + env.session_ttl_days * 86400000;

		// Guardar la sesión individual.
		await publisher.hSet(redisLoginKey, {
			user_id,
			session_id,
			ip_address,
			user_agent,
			created_at: new Date().toISOString(),
			expired_at: expiration
		});

		// Establecer la expiración de la sesión.
		await publisher.pExpireAt(redisLoginKey, expiration);

		// Agregar la sesión al índice del usuario.
		await publisher.zAdd(redisUserSessionsKey, {
			value: session_id,
			score: expiration
		});

		// Sincronizar sesiones y permisos.
		await this.synchronizePermissionsExpiration(user_id);
	}
}
