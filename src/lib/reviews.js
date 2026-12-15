import { useEffect, useState } from "react";
import { api } from "./api";

/* Approved reviews are public and change rarely, so one request is shared by
   every part of the page that needs it: the home section, the reviews page and
   the footer link. The cache is dropped on a full page load, which is enough
   for a site that only shows reviews after the owner approves them. */
let cache = null;
let request = null;
const listeners = new Set();

function load() {
  if (!request) {
    request = api("/reviews")
      .then((data) => ({ reviews: data.reviews || [], average: data.average || 0, count: data.count || 0 }))
      .catch(() => ({ reviews: [], average: 0, count: 0 }))
      .then((data) => {
        cache = data;
        request = null;
        listeners.forEach((listener) => listener(data));
        return data;
      });
  }
  return request;
}

export function useApprovedReviews() {
  const [data, setData] = useState(cache);
  useEffect(() => {
    let live = true;
    const update = (next) => {
      if (live) setData(next);
    };
    listeners.add(update);
    if (cache) update(cache);
    else load();
    return () => {
      live = false;
      listeners.delete(update);
    };
  }, []);
  return data;
}
