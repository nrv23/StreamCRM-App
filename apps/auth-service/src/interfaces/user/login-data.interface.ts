import { IUserDataResponse } from "./user-data.interface.ts";


export interface LoginDataResponse extends IUserDataResponse {
    access_token: string;
    expires_at: number;
    refresh_token: string;
    session_id?: string;
}