import { isObject } from '../guards.ts';
import type { MarkedOrder } from '../marking.ts';
import type { HttpClient, HttpResponse } from './http.ts';
import { WbResponseError } from './catalog.ts';

export interface NewOrder extends MarkedOrder {
  requiredMeta: string[];
}

const isNewOrder = (value: unknown): value is NewOrder =>
  isObject(value)
  && typeof value.id === 'number'
  && typeof value.article === 'string'
  && typeof value.warehouseId === 'number'
  && Array.isArray(value.skus)
  && Array.isArray(value.requiredMeta);

const describe = (response: HttpResponse): string => `HTTP ${response.status} ${JSON.stringify(response.data)}`;

export interface OrdersApi {
  getNewOrders(): Promise<NewOrder[]>;
  createSupply(name: string): Promise<string>;
  addToSupply(supplyId: string, orderIds: number[]): Promise<void>;
  /** Returns null on success, WB error text otherwise (not thrown: one bad code must not stop the rest). */
  attachSgtin(orderId: number, code: string): Promise<string | null>;
}

export const createOrdersApi = (http: HttpClient, marketplaceUrl: string): OrdersApi => ({
  async getNewOrders() {
    const response = await http.request('GET', `${marketplaceUrl}/api/v3/orders/new`);
    const data = response.data;
    if (response.status !== 200 || !isObject(data) || !Array.isArray(data.orders) || !data.orders.every(isNewOrder)) {
      throw new WbResponseError(`orders/new: ${describe(response)}`);
    }
    return data.orders;
  },

  async createSupply(name) {
    const response = await http.request('POST', `${marketplaceUrl}/api/v3/supplies`, { name });
    const data = response.data;
    if ((response.status !== 200 && response.status !== 201) || !isObject(data) || typeof data.id !== 'string') {
      throw new WbResponseError(`create supply: ${describe(response)}`);
    }
    return data.id;
  },

  async addToSupply(supplyId, orderIds) {
    const response = await http.request('PATCH', `${marketplaceUrl}/api/marketplace/v3/supplies/${encodeURIComponent(supplyId)}/orders`, { orders: orderIds });
    if (response.status !== 204 && response.status !== 200) throw new WbResponseError(`add to supply ${supplyId}: ${describe(response)}`);
  },

  async attachSgtin(orderId, code) {
    const response = await http.request('PUT', `${marketplaceUrl}/api/v3/orders/${orderId}/meta/sgtin`, { sgtins: [code] });
    return response.status === 204 || response.status === 200 ? null : describe(response);
  },
});
