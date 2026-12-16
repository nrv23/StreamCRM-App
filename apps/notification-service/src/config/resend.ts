import { Resend } from 'resend';
import { env } from './enviroment.ts';

const resendInstance = new Resend(env.resend_api_key);

export default resendInstance;
