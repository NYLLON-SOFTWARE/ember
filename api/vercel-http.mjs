import gateway from "../apps/vercel/dist/vercel-http.mjs";

export default {
  fetch(request) {
    return gateway.fetch(request);
  },
};
