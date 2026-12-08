// SPDX-License-Identifier: AGPL-3.0-only
//
// A cache that keeps at most a bound of values, for threads that share it.
// ANGLE's Metal backend keeps two in each cache partition (cache_partition.h):
// the functions it specializes from a partition's shader libraries, and the
// pipeline states it makes of them, so that another program of a source the
// partition has linked, or a later page of its BrowserContext, finds them
// instead of having them compiled again. The contexts of a partition may run
// on different threads, so the cache takes a lock of its own, and makes a
// missing value outside it. Generic over its keys and values, so that native
// tests check its bound, order and locking with values of their own.
#ifndef XRIO_GPU_BOUNDED_CACHE_H_
#define XRIO_GPU_BOUNDED_CACHE_H_

#include <cstddef>
#include <functional>
#include <list>
#include <mutex>
#include <optional>
#include <unordered_map>
#include <utility>

namespace xrio {

// Values by key, at most `capacity` of them. Putting a value into a full cache
// first forgets the `trim` least recently used, so that a cache that keeps
// filling up trims now and then rather than on every new value; Get(), Put()
// and GetOrMake() all count as a use.
template <typename Key,
          typename Value,
          typename Hash = std::hash<Key>,
          typename KeyEqual = std::equal_to<Key>>
class BoundedCache {
 public:
  // `trim` is at least 1 and at most `capacity`.
  BoundedCache(size_t capacity, size_t trim)
      : capacity_(capacity), trim_(trim) {}
  BoundedCache(const BoundedCache&) = delete;
  BoundedCache& operator=(const BoundedCache&) = delete;

  // The value kept for `key`, if any.
  std::optional<Value> Get(const Key& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = index_.find(key);
    if (found == index_.end()) {
      return std::nullopt;
    }
    order_.splice(order_.begin(), order_, found->second);
    return found->second->second;
  }

  // Keeps `value` for `key`, in place of any value kept for it.
  void Put(Key key, Value value) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (const auto found = index_.find(key); found != index_.end()) {
      found->second->second = std::move(value);
      order_.splice(order_.begin(), order_, found->second);
      return;
    }
    Insert(std::move(key), std::move(value));
  }

  // The value kept for `key`, or else the one `make(key)` makes, which the
  // cache then keeps. `make` returns a std::optional<Value>, empty when it
  // fails, and the cache then keeps nothing. It runs outside the lock, so that
  // a slow one, such as Metal's compile of a pipeline state, holds up no other
  // thread's use of the cache. Threads that miss the same key at once each
  // make a value, and all of them get the one kept first.
  template <typename Make>
  std::optional<Value> GetOrMake(Key key, Make make) {
    if (std::optional<Value> kept = Get(key)) {
      return kept;
    }
    std::optional<Value> made = make(std::as_const(key));
    if (!made) {
      return std::nullopt;
    }
    std::lock_guard<std::mutex> lock(mutex_);
    if (const auto found = index_.find(key); found != index_.end()) {
      order_.splice(order_.begin(), order_, found->second);
      return found->second->second;
    }
    Insert(std::move(key), std::move(*made));
    return order_.front().second;
  }

  // How many values the cache keeps.
  size_t size() {
    std::lock_guard<std::mutex> lock(mutex_);
    return order_.size();
  }

 private:
  using Order = std::list<std::pair<Key, Value>>;

  // Keeps `value` for `key`, which the cache keeps no value for, first
  // forgetting the `trim_` least recently used if the cache is full. Called
  // under `mutex_`.
  void Insert(Key key, Value value) {
    if (order_.size() >= capacity_) {
      for (size_t forgotten = 0; forgotten < trim_ && !order_.empty();
           ++forgotten) {
        index_.erase(order_.back().first);
        order_.pop_back();
      }
    }
    order_.emplace_front(std::move(key), std::move(value));
    index_.emplace(order_.front().first, order_.begin());
  }

  const size_t capacity_;
  const size_t trim_;
  std::mutex mutex_;
  // Guarded by `mutex_`. The most recently used first.
  Order order_;
  // Guarded by `mutex_`. Each key's place in `order_`.
  std::unordered_map<Key, typename Order::iterator, Hash, KeyEqual> index_;
};

}  // namespace xrio

#endif  // XRIO_GPU_BOUNDED_CACHE_H_
