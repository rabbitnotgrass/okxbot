const axios = require("axios");

class HttpClient {
  constructor(baseURL, apiKey, passphrase) {
    this.client = axios.create({
      baseURL,
      timeout: 10000, // 设置默认超时时间为10秒
      headers: {
        "Content-Type": "application/json",
      },
    });

    // 添加请求拦截器
    this.client.interceptors.request.use(
      (config) => {
        // 可以在这里对请求进行处理，比如添加 token 等
        return config;
      },
      (error) => {
        // 对请求错误做些什么
        return Promise.reject(error);
      }
    );

    // 添加响应拦截器
    this.client.interceptors.response.use(
      (response) => {
        // 对响应数据做些什么
        return response.data;
      },
      (error) => {
        // 对响应错误做些什么
        return Promise.reject(error);
      }
    );
    this.apiKey = apiKey;
    this.passphrase = passphrase;
  }

  // GET 请求
  async get(url, params) {
    try {
      const response = await this.client.get(url, {
        headers: {
          "OK-ACCESS-KEY": this.apiKey,
          "OK-ACCESS-PASSPHRASE": this.passphrase,
          "Content-Type": "application/json",
          ...params,
        },
      });
      return response.data;
    } catch (error) {
      console.error(`http client get, url: ${url}, messge: ${error.message}`);
    }
  }

  // POST 请求
  async post(url, data, customHeaders) {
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
      console.error(`http client post, url: ${url}, messge: ${error.message}`);
    }
  }
}

const OkxClient = new HttpClient(
  "https://www.okx.com/api/v5",
  process.env.APIKEY,
  process.env.PASSPHRASE
);

module.exports = OkxClient;
