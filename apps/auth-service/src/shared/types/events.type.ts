export const CREATE_USER = 'user.created';
export const UPDATE_USER = 'user.updated';
export const CHANGE_USER_STATUS = 'user.status.changed';
export const LOGIN_USER = 'user.logged_in';
export const LOGOUT_USER = 'user.logged_out';
export const GET_ME = 'user.get_me';
export const GET_USERS = 'user.get_users';
export const SET_USER_ROLES = 'user.set_roles';
export const SET_USER_PERMISSIONS = 'user.set_permissions';
export const NEW_AUTH_CODE = 'user.create.auth_code';
export const RESEND_AUTHCODE_USER = 'user.resend.auth_code';
export const CREATE_ROLE = 'role.create';
// db events
export const DB_CONNECTED = 'db_connected';

// auth constant events

export const AUTH_OUTBOX_EVENTS = 'auth_outbox_events';

export const ROOT_SESSION_REDIS_NAME = 'auth:session';
export const ROOT_ROLES_PERMISSIONS_REDIS_NAME = 'auth:role:permission';
export const ROOT_SESSION_USER_REDIS_NAME = 'auth:user:session';
