'use strict';

const https = require('node:https');
const fs = require('node:fs/promises');

const TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const CA_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const MAX_RESPONSE_BYTES = 256 * 1024;

function getPod({ host, port, namespace, name, token, ca, timeoutMs }) {
  const podPath = `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}`;
  return new Promise((resolve, reject) => {
    const request = https.request({
      host,
      port,
      path: podPath,
      method: 'GET',
      ca,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      timeout: timeoutMs
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) request.destroy(new Error('Kubernetes pod response too large'));
      });
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('timeout', () => request.destroy(new Error('Kubernetes API request timed out')));
    request.on('error', reject);
    request.end();
  });
}

/** Returns true only when the lock's exact Kubernetes pod identity is gone. */
function createPodTerminationChecker({ env = process.env, readFile = fs.readFile, requestPod = getPod, timeoutMs = 5000 } = {}) {
  return async (owner) => {
    if (!owner?.podName || !owner.podNamespace || !owner.podUid || !env.KUBERNETES_SERVICE_HOST) return false;
    try {
      const [token, ca] = await Promise.all([readFile(TOKEN_FILE, 'utf8'), readFile(CA_FILE)]);
      const port = Number(env.KUBERNETES_SERVICE_PORT_HTTPS || env.KUBERNETES_SERVICE_PORT || 443);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
      const response = await requestPod({
        host: env.KUBERNETES_SERVICE_HOST,
        port,
        namespace: owner.podNamespace,
        name: owner.podName,
        token: token.trim(),
        ca,
        timeoutMs
      });
      if (response.status === 404) return true;
      if (response.status !== 200) return false;
      const pod = JSON.parse(response.body);
      if (pod.metadata?.uid !== owner.podUid) return true;
      return ['Succeeded', 'Failed'].includes(pod.status?.phase);
    } catch {
      return false;
    }
  };
}

module.exports = { createPodTerminationChecker };