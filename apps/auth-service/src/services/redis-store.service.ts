import { env } from "../config/enviroment.ts";
import { RedisBootstrap } from "../config/redis.ts";
import { RolePermissionRepository } from "../repository/permission/role-permission.repository.ts";
import { UserRoleRepository } from "../repository/user/user_role.repository.ts";
import { ROOT_SESSION_REDIS_NAME, ROOT_ROLES_PERMISSIONS_REDIS_NAME } from "../shared/types/events.type.ts";



export class RedisStoreService {

    private readonly EXPIRE_SESSION_TIME = Date.now() + env.session_ttl_days * 24 * 60 * 60 * 1000
    constructor(
        private readonly _redisInstance: RedisBootstrap,
        private readonly _userRolesRepository: UserRoleRepository,
        private readonly _rolePermissions: RolePermissionRepository,
    ) {



    }

    /*
      roles,
            permissions: permissions.map(permission => permission.code),

    */

    private async  getOrLoadPermissions(user_id: number) {

        // validar si tiene los permisos en caché


        // devolverlos si ya estan en redis

        // sino buscarlos, guardarlos en redis y devolverlos

       const [roles, permissions] = await Promise.all([
            this._userRolesRepository.getRolesByUserId(user_id),
            this._rolePermissions.getPermissionsByRoleIdAndUserId(user_id),
       ])

       return {
            roles,
            permissions: permissions.map(permission => permission.code),
       }
    }

    async saveLoginSession(
        user_id: number, session_id: string
    ) {
        const redisPermissionsKey = `${ROOT_ROLES_PERMISSIONS_REDIS_NAME}:${user_id}`;
        const redisLoginKey = `${ROOT_SESSION_REDIS_NAME}:${session_id}`;

        const publisher = this._redisInstance.getPublisher();
        await publisher.hSet(redisLoginKey,  {
            user_id,
            session_id,
            date: new Date().toISOString(),
        });

        // Opcional recomendado: expirar la clave según session_ttl_days
        await publisher.expire(redisLoginKey, this.EXPIRE_SESSION_TIME);

        const rolePermissions = await this.getOrLoadPermissions(user_id);
        await publisher.hSet(redisPermissionsKey,{
            roles: JSON.stringify(rolePermissions.roles),
            permissions: JSON.stringify(rolePermissions.permissions),
        });

        await publisher.expire(redisPermissionsKey, this.EXPIRE_SESSION_TIME);

    }
}