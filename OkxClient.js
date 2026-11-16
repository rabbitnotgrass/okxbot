
const axios = require("axios");

class HttpClient {
  constructor(baseURL, apiKey, passphrase) {
    this.client = axios.create({
      baseURL,
      timeout: 10000,
      headers: {
        "Content-Type": "application/json",
      },
    });

    this.client.interceptors.request.use(
      (config) => config,
      (error) => Promise.reject(error)
    );

    this.client.interceptors.response.use(
      (response) => response.data,
      (error) => Promise.reject(error)
    );

    this.apiKey = apiKey;
    this.passphrase = passphrase;
  }

  async get(url, customHeaders = {}) {
    try {
      const response = await this.client.get(url, {
        headers: {
          "OK-ACCESS-KEY": this.apiKey,
          "OK-ACCESS-PASSPHRASE": this.passphrase,
          "Content-Type": "application/json",
          ...customHeaders,
        },
      });

      return response.data;
    } catch (error) {
      console.error(
        `[OKX GET] ${url}: ${error.message}`
      );
      throw error;
    }
  }

  async post(url, data, customHeaders = {}) {
    try {
      const response = await this.client.post(url, data, {
        headers: {
          "OK-ACCESS-KEY": this.apiKey,
          "OK-ACCESS-PASSPHRASE": this.passphrase,
          "Content-Type": "application/json",
          ...customHeaders,
        },
      });

      return response.data;
    } catch (error) {
      console.error(
        `[OKX POST] ${url}: ${error.message}`
      );
      throw error;
    }
  }
}

const clients = new Map();

function getOkxClient(accountId = "default") {
  if (
    typeof accountId !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(accountId)
  ) {
    throw new Error(`Invalid OKX accountId: ${accountId}`);
  }

  if (clients.has(accountId)) {
    return clients.get(accountId);
  }

  // default 使用原来的环境变量
  // 其他账号使用 OKX_账号标识_APIKEY 等环境变量
  const prefix =
    accountId === "default"
      ? ""
      : `OKX_${accountId.toUpperCase()}_`;

  const config = {
    apiKey: process.env[`${prefix}APIKEY`],
    secretKey: process.env[`${prefix}SECRETKEY`],
    passphrase: process.env[`${prefix}PASSPHRASE`],
  };

  if (
    !config.apiKey ||
    !config.secretKey ||
    !config.passphrase
  ) {
    throw new Error(
      `OKX account credentials incomplete: ${accountId}`
    );
  }

  const client = new HttpClient(
    process.env.OKX_BASE_URL || "https://www.okx.com/api/v5",
    config.apiKey,
    config.passphrase
  );

  const result = {
    client,
    secretKey: config.secretKey,
  };

  clients.set(accountId, result);

  return result;
}

module.exports = getOkxClient;
