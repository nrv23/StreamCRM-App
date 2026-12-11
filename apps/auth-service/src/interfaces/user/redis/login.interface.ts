export interface ILoginRedis {
    user_id: number;
    roles: string;       // JSON de GetUserRolesResponse[]
    permissions: string; // JSON de string[]
    date: string;
}