import { env } from './enviroment.ts';

import axios from 'axios';
import FormData from 'form-data';

async function whatsSmsClient(phone: string, message: string) {
	// Define the API details
	const form = new FormData();
	form.append('secret', env.whatssms.api_key);
	form.append('mode', env.whatssms.mode);
	form.append('phone', phone);
	form.append('message', message);
	form.append('gateway', env.whatssms.gateway_id.toString());
	const response = await axios.post(env.whatssms.api_url + '/send/sms', form, {
		headers: form.getHeaders()
	});

	return response.data;
}

export default whatsSmsClient;
